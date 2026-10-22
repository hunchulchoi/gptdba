import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EmbeddingFailedError, OperationCancelledError } from "@gptdba/core";
import { OpenAiEmbeddingProvider, OpenAiEmbeddingOptions } from "../src/embedding/openAiEmbeddingProvider";

interface Seen {
  headers: IncomingMessage["headers"];
  url: string;
  body: { model: string; input: string[]; dimensions?: number; encoding_format?: string };
}
type Handler = (req: Seen, res: ServerResponse, attempt: number) => void;

const SECRET_KEY = "sk-test-SECRET-KEY-0123456789";
const vectorFor = (text: string, dimension: number): number[] => Array.from({ length: dimension }, (_, i) => (i === 0 ? text.length : 0.5));

describe("OpenAiEmbeddingProvider", () => {
  let server: Server;
  let baseUrl: string;
  let handler: Handler;
  let seen: Seen[];
  let sleeps: number[];

  beforeEach(async () => {
    seen = [];
    sleeps = [];
    handler = (req, res) => ok(res, req.body.input, req.body.dimensions ?? 4);
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry: Seen = { headers: req.headers, url: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
        seen.push(entry);
        handler(entry, res, seen.length);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function ok(res: ServerResponse, input: string[], dimension: number, order: number[] = input.map((_, i) => i)): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: order.map((index) => ({ object: "embedding", index, embedding: vectorFor(input[index], dimension) })), model: "m", usage: {} }));
  }
  const fail = (res: ServerResponse, status: number, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify({ error: { message: `provider said no ${SECRET_KEY} and some input text`, type: "x" } }));
  };
  const make = (options: Partial<OpenAiEmbeddingOptions> = {}): OpenAiEmbeddingProvider =>
    new OpenAiEmbeddingProvider({
      apiKey: SECRET_KEY,
      baseUrl,
      model: "text-embedding-3-small",
      dimension: 4,
      timeoutMs: 2000,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      random: () => 0,
      sleep: async (ms) => void sleeps.push(ms),
      ...options,
    });

  it("describes itself as provider, model, dimension and destination", () => {
    const provider = make({ baseUrl: "https://api.openai.com/v1", dimension: 1536 });

    expect(provider).toMatchObject({ id: "openai", model: "text-embedding-3-small", dimension: 1536, maxBatch: 64, destination: "api.openai.com" });
  });

  it("posts model, input and dimensions with the bearer key and returns vectors in input order", async () => {
    handler = (req, res) => ok(res, req.body.input, 4, [2, 0, 1]); // response order differs from input order

    const vectors = await make().embed(["alpha", "be", "gamma-long"]);

    expect(vectors.map((vector) => vector[0])).toEqual([5, 2, 10]);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/v1/embeddings");
    expect(seen[0].headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
    expect(seen[0].body).toEqual({ model: "text-embedding-3-small", input: ["alpha", "be", "gamma-long"], dimensions: 4, encoding_format: "float" });
  });

  it("does not send a dimensions parameter to models that do not support it", async () => {
    await make({ model: "text-embedding-ada-002" }).embed(["x"]);

    expect(seen[0].body.dimensions).toBeUndefined();
  });

  it("splits more texts than maxBatch into several requests and keeps the order", async () => {
    const texts = Array.from({ length: 7 }, (_, i) => "x".repeat(i + 1));

    const vectors = await make({ maxBatch: 3 }).embed(texts);

    expect(seen.map((entry) => entry.body.input.length)).toEqual([3, 3, 1]);
    expect(vectors.map((vector) => vector[0])).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("returns nothing and sends nothing for an empty list", async () => {
    expect(await make().embed([])).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("retries 429 after the provider's retry-after and then succeeds", async () => {
    handler = (req, res, attempt) => (attempt === 1 ? fail(res, 429, { "retry-after": "2" }) : ok(res, req.body.input, 4));

    const vectors = await make().embed(["a"]);

    expect(vectors).toHaveLength(1);
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it("retries 5xx with exponential backoff and gives up after maxRetries with a retryable error", async () => {
    handler = (_req, res) => fail(res, 503);

    const error = await make({ maxRetries: 3 }).embed(["a"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingFailedError);
    expect(error).toMatchObject({ reason: "UNAVAILABLE", retryable: true });
    expect(seen).toHaveLength(4);
    expect(sleeps).toEqual([100, 200, 400]);
  });

  it("reports a 429 whose retry-after exceeds the cap without waiting for it", async () => {
    handler = (_req, res) => fail(res, 429, { "retry-after": "3600" });

    const error = await make({ maxDelayMs: 5000 }).embed(["a"]).catch((e: unknown) => e);

    expect(error).toMatchObject({ reason: "RATE_LIMITED", retryable: true, retryAfterMs: 3_600_000 });
    expect(sleeps).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it.each([401, 403])("treats %i as AUTHENTICATION_FAILED and does not retry", async (status) => {
    handler = (_req, res) => fail(res, status);

    const error = await make().embed(["a"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingFailedError);
    expect(error).toMatchObject({ reason: "AUTHENTICATION_FAILED", retryable: false });
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry other 4xx", async () => {
    handler = (_req, res) => fail(res, 400);

    const error = await make().embed(["a"]).catch((e: unknown) => e);

    expect(error).toMatchObject({ reason: "INVALID_REQUEST", retryable: false });
    expect(seen).toHaveLength(1);
  });

  it("rejects vectors of the wrong dimension or count without retrying", async () => {
    handler = (req, res) => ok(res, req.body.input, 3);
    expect(await make().embed(["a"]).catch((e: unknown) => e)).toMatchObject({ reason: "BAD_RESPONSE", retryable: false });
    expect(seen).toHaveLength(1);

    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    };
    expect(await make().embed(["a", "b"]).catch((e: unknown) => e)).toMatchObject({ reason: "BAD_RESPONSE" });

    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>proxy</html>");
    };
    expect(await make().embed(["a"]).catch((e: unknown) => e)).toMatchObject({ reason: "BAD_RESPONSE" });
  });

  it("times out a request that never answers and retries it as a transient failure", async () => {
    handler = () => undefined; // never responds

    const error = await make({ timeoutMs: 40, maxRetries: 1 }).embed(["a"]).catch((e: unknown) => e);

    expect(error).toMatchObject({ reason: "TIMEOUT", retryable: true });
    expect(seen).toHaveLength(2);
  });

  it("treats a refused connection as transient", async () => {
    const error = await make({ baseUrl: "http://127.0.0.1:1/v1", maxRetries: 1 }).embed(["a"]).catch((e: unknown) => e);

    expect(error).toMatchObject({ reason: "UNAVAILABLE", retryable: true });
    expect(sleeps).toEqual([100]);
  });

  it("stops at once when the caller's signal aborts, in flight or while backing off", async () => {
    handler = () => undefined;
    const inFlight = new AbortController();
    const pending = make().embed(["a"], { signal: inFlight.signal }).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 30));
    inFlight.abort();
    expect(await pending).toBeInstanceOf(OperationCancelledError);

    const during = new AbortController();
    handler = (_req, res) => fail(res, 503);
    const error = await make({
      sleep: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => {
          during.abort();
          signal?.aborted ? reject(new OperationCancelledError("embedding")) : signal?.addEventListener("abort", () => reject(new OperationCancelledError("embedding")));
        }),
    })
      .embed(["a"], { signal: during.signal })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OperationCancelledError);

    const already = new AbortController();
    already.abort();
    const before = seen.length;
    expect(await make().embed(["a"], { signal: already.signal }).catch((e: unknown) => e)).toBeInstanceOf(OperationCancelledError);
    expect(seen.length).toBe(before);
  });

  it("never exposes the key, the provider's reply or the input text in its errors", async () => {
    handler = (_req, res) => fail(res, 401);
    const secretInput = "ultra-secret-column-name";

    const error = (await make().embed([secretInput]).catch((e: unknown) => e)) as Error;

    const text = [error.message, JSON.stringify(error), String(error.stack), Object.keys(error).join(",")].join("\n");
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain(secretInput);
    expect(text).not.toContain("provider said no");
    expect(String(JSON.stringify(make()))).not.toContain(SECRET_KEY);
  });

  it("requires a key", () => {
    expect(() => make({ apiKey: "" })).toThrow(/apiKey/);
  });
});
