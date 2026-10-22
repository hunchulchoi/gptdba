import { createServer, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EmbeddingFailedError, SearchService } from "@gptdba/core";
import { OpenAiEmbeddingProvider } from "../src/embedding/openAiEmbeddingProvider";
import { PostgresConnectionRepository } from "../src/store/postgres/postgresConnectionRepository";
import { PostgresVectorSearchBackend } from "../src/store/postgres/postgresVectorSearchBackend";
import { EnvelopeSecretVault, createKeyRing } from "@gptdba/core";
import { randomBytes } from "node:crypto";
import { hasTestDatabase } from "./support/pgTestDb";
import { SemanticKit, makeSemanticKit } from "./support/semanticKit";

/** The opt-in is re-read from the database before EVERY provider attempt, so another instance's disable ends sending at once. */
describe.skipIf(!hasTestDatabase)("authoritative opt-in check before each provider attempt", () => {
  let http: Server;
  let baseUrl: string;
  let requests: number;
  let respond: (res: ServerResponse, attempt: number) => void;
  let k: SemanticKit | undefined;

  const ok = (res: ServerResponse): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ index: 0, embedding: Array.from({ length: 4 }, () => 0.5) }] }));
  };
  beforeEach(async () => {
    requests = 0;
    respond = ok;
    http = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests += 1;
        respond(res, requests);
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`;
  });
  afterEach(async () => {
    await k?.worker.deactivate();
    await k?.drop();
    k = undefined;
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  const provider = (sleep?: (ms: number) => Promise<void>, extra: object = {}) =>
    new OpenAiEmbeddingProvider({ apiKey: "sk-test", baseUrl, dimension: 4, maxBatch: 3, baseDelayMs: 10, sleep, random: () => 0, timeoutMs: 2000, ...extra });
  /** "Instance B": its own repository object over the same database. */
  const instanceB = (kit: SemanticKit) => new PostgresConnectionRepository(kit.pool, new EnvelopeSecretVault(createKeyRing({ current: "t", keys: { t: randomBytes(32) } })), { schema: kit.schemaName });
  const off = { enabled: false, approvedBy: null, approvedAt: null };

  it("worker: no request is sent when another instance disabled the connection after the worker's own check", async () => {
    k = await makeSemanticKit({ providerOverride: provider() });
    await k.worker.activate();
    const c = await k.connection();
    await k.lexical.index([k.doc(c, "orders", "x")]);
    await k.setEnabled(c.id, true);
    const todo = k.store.todo.bind(k.store);
    k.store.todo = async (...args) => {
      const rows = await todo(...args);
      await instanceB(k!).setSemanticSearch(c.id, off); // B switches it off between the worker's read and the provider call
      return rows;
    };

    await k.worker.sweep();

    expect(requests).toBe(0);
    expect(await k.vectorRows(c.id)).toEqual([]);
  });

  it("worker: a retry attempt is not made once another instance disabled the connection during the backoff", async () => {
    let b: PostgresConnectionRepository | undefined;
    let cid = "";
    respond = (res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end("{}");
    };
    k = await makeSemanticKit({ providerOverride: provider(async () => void (await b!.setSemanticSearch(cid, off)), { maxRetries: 3 }) });
    b = instanceB(k);
    await k.worker.activate();
    const c = await k.connection();
    cid = c.id;
    await k.lexical.index([k.doc(c, "orders", "x")]);
    await k.setEnabled(c.id, true);

    await k.worker.sweep();

    expect(requests).toBe(1); // the first attempt only; the window is one HTTP request
    expect(await k.vectorRows(c.id)).toEqual([]); // cancelled, not recorded as a provider failure
  });

  it("query embedding: no retry after the connection was disabled or archived meanwhile", async () => {
    let b: PostgresConnectionRepository | undefined;
    let cid = "";
    respond = (res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end("{}");
    };
    k = await makeSemanticKit({ providerOverride: provider(async () => void (await b!.setSemanticSearch(cid, off)), { maxRetries: 3 }) });
    b = instanceB(k);
    const c = await k.connection();
    cid = c.id;
    await k.setEnabled(c.id, true);
    const vector = new PostgresVectorSearchBackend(k.pool, k.provider, { schema: k.schemaName });

    const error = await vector.search({ text: "sales", modes: ["semantic"], scope: { connectionIds: [c.id] }, limit: 5 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingFailedError);
    expect(requests).toBe(1);

    await k.setEnabled(c.id, true);
    respond = (res) => {
      res.writeHead(429, { "retry-after": "1" });
      res.end("{}");
    };
    requests = 0;
    const archivedDuringBackoff = new PostgresVectorSearchBackend(
      k.pool,
      provider(async () => void (await k!.pool.query(`update "${k!.schemaName}".connections set archived_at = now() where id = $1`, [c.id])), { maxRetries: 3 }),
      { schema: k.schemaName },
    );
    expect(await archivedDuringBackoff.search({ text: "other words", modes: ["semantic"], scope: { connectionIds: [c.id] }, limit: 5 }).catch((e: unknown) => e)).toBeInstanceOf(EmbeddingFailedError);
    expect(requests).toBe(1);
  });

  it("query embedding: gives up within the time budget and the search degrades to lexical results", async () => {
    respond = () => undefined; // never answers
    k = await makeSemanticKit({ providerOverride: provider(undefined, { maxRetries: 5, timeoutMs: 10_000 }) });
    const c = await k.connection();
    await k.lexical.index([k.doc(c, "orders", "x")]);
    await k.setEnabled(c.id, true);
    const service = new SearchService([k.lexical, new PostgresVectorSearchBackend(k.pool, k.provider, { schema: k.schemaName, queryBudgetMs: 150 })]);
    const started = Date.now();

    const result = await service.search({ text: "orders", scope: { connectionIds: [c.id] } });

    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.hits.map((hit) => hit.objectId)).toEqual(["table:orders"]);
    expect(result.degraded).toEqual([{ mode: "semantic", reason: "backend_error", code: "EMBEDDING_FAILED" }]);
  });
});
