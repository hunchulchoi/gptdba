/**
 * Semantic search evaluation (docs/decisions/gptweb-18-19-semantic-search.md §5). Collects the sources listed in
 * docs/eval/semantic-queries.json into a THROWAWAY application schema, embeds them with the real provider and
 * compares lexical-only against hybrid search: recall@5, recall@10, MRR and latency (p50/p95).
 *
 *   OPENAI_API_KEY=... DATABASE_URL=... GPTDBA_TEST_POSTGRE_URL=... npm run eval:semantic -w @gptdba/server
 *   options: --queries <file>   --json   (OPENAI_BASE_URL / GPTDBA_EMBEDDING_* apply as for the server)
 *
 * It sends the collected metadata (names, columns, comments; no row data) of the source databases to the embedding
 * provider and the query texts, so it needs a real key and refuses to run without one. Sources are only read.
 * The schema `gptdba_test_eval_<hex>` is dropped at the end. Neither the key nor any URL is printed.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { createDefaultAdapterRegistry } from "@gptdba/adapters";
import { EnvelopeSecretVault, SearchService, createKeyRing, embeddingModelId } from "@gptdba/core";
import { EmbeddingWorker } from "../src/embedding/embeddingWorker";
import { OpenAiEmbeddingProvider } from "../src/embedding/openAiEmbeddingProvider";
import { loadEmbeddingConfig } from "../src/embedding/semanticConfig";
import { CollectionRunner } from "../src/jobs/collectionRunner";
import { SearchIndexer } from "../src/jobs/searchIndexer";
import { createApplicationPool, runMigrations } from "../src/store/postgres/migrate";
import { PostgresCollectionJobStore } from "../src/store/postgres/postgresCollectionJobStore";
import { PostgresConnectionRepository } from "../src/store/postgres/postgresConnectionRepository";
import { PostgresEmbeddingStore } from "../src/store/postgres/postgresEmbeddingStore";
import { PostgresLexicalSearchBackend } from "../src/store/postgres/postgresLexicalSearchBackend";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { PostgresVectorSearchBackend } from "../src/store/postgres/postgresVectorSearchBackend";
import { EvalAbort, runWithCleanup } from "./evalRun";
import { QueryScore, Summary, scoreQuery, summarize } from "./semanticEvalMetrics";

interface EvalFile {
  sources: { id: string; adapterId: string; urlEnv: string }[];
  queries: { id: string; source: string; kind: string; text: string; expected: string[] }[];
}

function fail(message: string): never {
  throw new EvalAbort(message);
}

function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function main(onCleanup: (fn: () => Promise<void>) => void): Promise<void> {
  // The key check comes first: nothing else (database, schema) is touched without it.
  const config = loadEmbeddingConfig(process.env);
  if (!config.provider) {
    fail("semantic eval needs OPENAI_API_KEY (and GPTDBA_SEMANTIC_SEARCH must not be off). It sends collected metadata and the query texts to the embedding provider; nothing was run.");
  }
  const databaseUrl = process.env.DATABASE_URL ?? fail("DATABASE_URL is required (a database where a throwaway gptdba_test_eval_* schema may be created)");
  const queriesPath = argValue("--queries") ?? path.resolve(__dirname, "../../../docs/eval/semantic-queries.json");
  const file = JSON.parse(readFileSync(queriesPath, "utf8")) as EvalFile;
  const sources = file.sources.map((source) => {
    const url = process.env[source.urlEnv];
    return url ? { ...source, url: new URL(url) } : fail(`${source.urlEnv} is required for source ${source.id}`);
  });

  const schema = `gptdba_test_eval_${randomBytes(5).toString("hex")}`;
  const migrator = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool: Pool | undefined;
  let worker: EmbeddingWorker | undefined;
  // Registered before anything is created; they run (reverse order) on success, abort and failure alike.
  onCleanup(async () => void (await migrator.end()));
  onCleanup(async () => void (await migrator.query(`drop schema if exists "${schema}" cascade`)));
  onCleanup(async () => void (await pool?.end()));
  onCleanup(async () => void (await worker?.deactivate()));
  {
    await runMigrations(migrator, { schema });
    pool = await createApplicationPool(databaseUrl, { schema });
    const storeOptions = { schema };
    const vault = new EnvelopeSecretVault(createKeyRing({ current: "eval", keys: { eval: randomBytes(32) } }));
    const connections = new PostgresConnectionRepository(pool, vault, storeOptions);
    const metadata = new PostgresMetadataRepository(pool, storeOptions);
    const jobs = new PostgresCollectionJobStore(pool, storeOptions);
    const lexical = new PostgresLexicalSearchBackend(pool, storeOptions);
    const indexer = new SearchIndexer({ metadata, overlays: new PostgresOverlayRepository(pool, storeOptions), store: lexical });
    const runner = new CollectionRunner({
      jobs,
      metadata,
      adapters: createDefaultAdapterRegistry(),
      connections,
      indexSearch: (id, signal) => indexer.reindex(id, { signal }),
      options: { timeoutMs: 5 * 60_000 },
    });

    const provider = new OpenAiEmbeddingProvider(config.provider);
    const store = new PostgresEmbeddingStore(pool, storeOptions);
    worker = new EmbeddingWorker({ provider, store, options: { ...config.worker, sweepIntervalMs: 0 } });
    await worker.activate();

    const connectionOf = new Map<string, string>();
    for (const source of sources) {
      const created = await connections.create(
        {
          name: `eval-${source.id}`,
          adapterId: source.adapterId,
          host: source.url.hostname,
          port: Number(source.url.port || 5432),
          databaseName: decodeURIComponent(source.url.pathname.slice(1)),
          username: decodeURIComponent(source.url.username),
          options: source.url.searchParams.get("sslmode") === "require" ? { ssl: true } : {},
        },
        { createdBy: null, password: decodeURIComponent(source.url.password) },
      );
      const started = await runner.start(created.id, null);
      await runner.idle();
      const done = await jobs.get(created.id, started.id);
      if (done?.status !== "succeeded") {
        fail(`collection of source ${source.id} did not succeed`);
      }
      await connections.setSemanticSearch(created.id, { enabled: true, approvedBy: null, approvedAt: new Date().toISOString() });
      connectionOf.set(source.id, created.id);
      console.log(`collected ${source.id}`);
    }

    await worker.sweep();
    for (const [sourceId, connectionId] of connectionOf) {
      const status = await store.status(connectionId, embeddingModelId(provider));
      console.log(`embedded ${sourceId}: ${JSON.stringify(status.counts)}${status.lastError ? ` lastError=${status.lastError}` : ""}`);
      if (status.counts.pending + status.counts.failed > 0) {
        fail(`embedding of ${sourceId} is incomplete; aborting (see counts above)`);
      }
    }

    // Expected objects must exist, otherwise a typo in the query file would silently lower the scores.
    for (const query of file.queries) {
      const connectionId = connectionOf.get(query.source) ?? fail(`unknown source ${query.source} in ${query.id}`);
      const latest = await metadata.forConnection(connectionId).getLatestCollection();
      for (const id of query.expected) {
        if (!(await metadata.forConnection(connectionId).getSchemaObject(id, { collectionId: latest?.id }))?.data) {
          fail(`${query.id}: expected object ${id} is not in the collected metadata`);
        }
      }
    }

    const services = {
      lexical: new SearchService([lexical]),
      hybrid: new SearchService([lexical, new PostgresVectorSearchBackend(pool, provider, { ...storeOptions, ...(config.minSimilarity === undefined ? {} : { minSimilarity: config.minSimilarity }) })]),
    };
    type Row = QueryScore & { ms: number; kind: string; id: string; top: string[] };
    const rows: Record<"lexical" | "hybrid", Row[]> = { lexical: [], hybrid: [] };
    for (const query of file.queries) {
      const connectionId = connectionOf.get(query.source) as string;
      for (const mode of ["lexical", "hybrid"] as const) {
        const started = performance.now();
        const response = await services[mode].search({ text: query.text, scope: { connectionIds: [connectionId] }, limit: 10 });
        const ms = performance.now() - started;
        const ranked = response.hits.map((hit) => hit.objectId);
        rows[mode].push({ ...scoreQuery(ranked, query.expected), ms, kind: query.kind, id: query.id, top: ranked.slice(0, 5) });
      }
    }

    const fmt = (s: Summary): string => `n=${s.queries} recall@5=${s.recall5.toFixed(3)} recall@10=${s.recall10.toFixed(3)} MRR=${s.mrr.toFixed(3)} p50=${s.p50.toFixed(0)}ms p95=${s.p95.toFixed(0)}ms`;
    const kinds = ["all", ...new Set(file.queries.map((query) => query.kind))];
    const report: Record<string, Record<string, Summary>> = {};
    for (const kind of kinds) {
      report[kind] = {};
      for (const mode of ["lexical", "hybrid"] as const) {
        report[kind][mode] = summarize(rows[mode].filter((row) => kind === "all" || row.kind === kind));
        if (!process.argv.includes("--json")) {
          console.log(`${kind.padEnd(13)} ${mode.padEnd(8)} ${fmt(report[kind][mode])}`);
        }
      }
    }
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ model: embeddingModelId(provider), report }, null, 2));
    } else {
      console.log("\nQueries where hybrid found fewer expected objects in the top 10 than lexical:");
      rows.hybrid.forEach((row, i) => {
        if (row.recall10 < rows.lexical[i].recall10) {
          console.log(`  ${row.id} ${file.queries[i].text}`);
        }
      });
      console.log("Queries missed by hybrid (recall@10 = 0):", rows.hybrid.filter((row) => row.recall10 === 0).map((row) => row.id).join(", ") || "none");
    }
  }
}

runWithCleanup(main).then((code) => {
  process.exitCode = code;
});
