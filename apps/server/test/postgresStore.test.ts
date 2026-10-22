import { Pool, PoolClient } from "pg";
import { testDatabaseUrl } from "./support/pgTestDb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CollectionRun } from "@gptdba/core";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { generatedMetadata } from "./support/metadata";
import { TestSchema, hasTestDatabase, insertConnection, migratedSchema } from "./support/pgTestDb";

const run = (id: string, extra: Partial<CollectionRun> = {}): CollectionRun => ({ id, startedAt: "2026-02-01T00:00:00.000Z", ...extra });

/** Raw INSERT of a collections row for tests that need exact control over status/timestamps. */
async function insertCollection(
  pool: Pool,
  schema: string,
  connectionId: string,
  o: { status: "running" | "succeeded" | "failed"; publishedAgoHours?: number; finishedAgoDays?: number; pinned?: boolean; createdAgoHours?: number },
): Promise<string> {
  const published = o.status === "succeeded";
  const result = await pool.query(
    `insert into "${schema}".collections
       (connection_id, status, adapter_id, pinned, started_at, finished_at, published_at, error_code, created_at)
     values ($1, $2, 'postgres', $3, now(),
       case when $2 = 'running' then null else now() - make_interval(days => $5::int) end,
       case when $2 = 'succeeded' then now() - make_interval(hours => $4::int) else null end,
       case when $2 = 'failed' then 'TEST' else null end,
       now() - make_interval(hours => $6::int))
     returning id`,
    [connectionId, o.status, o.pinned ?? false, o.publishedAgoHours ?? 0, o.finishedAgoDays ?? 0, o.createdAgoHours ?? 0],
  );
  expect(published || o.pinned !== true).toBe(true);
  return result.rows[0].id as string;
}

describe.skipIf(!hasTestDatabase)("PostgreSQL application store invariants", () => {
  let t: TestSchema;
  let repo: PostgresMetadataRepository;
  const q = (sql: string, params?: unknown[]) => t.pool.query(sql.replace(/\$S/g, `"${t.schema}"`), params);

  beforeAll(async () => {
    t = await migratedSchema();
    repo = new PostgresMetadataRepository(t.pool, { schema: t.schema });
  });
  afterAll(async () => {
    await t?.drop();
  });

  it("rejects a child row that points at another connection's collection (composite FK)", async () => {
    const a = await insertConnection(t.pool, t.schema);
    const b = await insertConnection(t.pool, t.schema);
    const collectionOfA = await insertCollection(t.pool, t.schema, a, { status: "succeeded" });

    await expect(
      q("insert into $S.collected_schemas (connection_id, collection_id, schema_key, name) values ($1, $2, 's', 's')", [b, collectionOfA]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      q("insert into $S.collected_schemas (connection_id, collection_id, schema_key, name) values ($1, $2, 's', 's')", [a, collectionOfA]),
    ).resolves.toBeDefined();
  });

  it("rejects an object whose schema belongs to another collection of the same connection", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const one = await insertCollection(t.pool, t.schema, c, { status: "succeeded", publishedAgoHours: 2 });
    const two = await insertCollection(t.pool, t.schema, c, { status: "succeeded", publishedAgoHours: 1 });
    await q("insert into $S.collected_schemas (connection_id, collection_id, schema_key, name) values ($1, $2, 's', 's')", [c, one]);

    await expect(
      q("insert into $S.schema_objects (connection_id, collection_id, object_key, schema_key, kind, name) values ($1, $2, 'table:s.x', 's', 'table', 'x')", [c, two]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("allows only one pending/running collection per connection", async () => {
    const c = await insertConnection(t.pool, t.schema);
    await insertCollection(t.pool, t.schema, c, { status: "running" });

    await expect(insertCollection(t.pool, t.schema, c, { status: "running" })).rejects.toMatchObject({
      code: "23505",
      constraint: "collections_one_active_uq",
    });
    // The repository reports the same situation as a conflict, not as a driver error.
    await expect(repo.saveCollection(c, run("while-running"), generatedMetadata(1))).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    // Another connection is unaffected.
    const other = await insertConnection(t.pool, t.schema);
    await expect(repo.saveCollection(other, run("other-conn"), generatedMetadata(1))).resolves.toMatchObject({ sourceRunId: "other-conn" });
  });

  it("never shows a failed collection as the latest, keeps a masked error, and allows retrying the same run id", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const good = await repo.saveCollection(c, run("good"), generatedMetadata(2));
    const duplicate = generatedMetadata(2);
    duplicate.objects.push({ ...duplicate.objects[0] }); // same object id twice -> primary key violation inside the load

    await expect(repo.saveCollection(c, run("bad"), duplicate)).rejects.toMatchObject({ code: "QUERY_FAILED" });

    expect((await repo.forConnection(c).getLatestCollection())?.id).toBe(good.id);
    expect((await repo.forConnection(c).listCollections()).map((r) => r.id)).toEqual([good.id]);
    const failed = await q("select status, error_code, error_message, finished_at, published_at from $S.collections where connection_id = $1 and status = 'failed'", [c]);
    expect(failed.rows).toHaveLength(1);
    expect(failed.rows[0]).toMatchObject({ error_code: "23505", published_at: null });
    expect(failed.rows[0].finished_at).not.toBeNull();
    expect(failed.rows[0].error_message).not.toContain("table:public.t0"); // driver detail (key values) is not stored
    const children = await q("select count(*)::int as n from $S.schema_objects o join $S.collections c using (connection_id) where c.status = 'failed' and c.id = o.collection_id and c.connection_id = $1", [c]);
    expect(children.rows[0].n).toBe(0);

    await expect(repo.saveCollection(c, run("bad"), generatedMetadata(1))).resolves.toMatchObject({ sourceRunId: "bad" });
  });

  it("keeps the previous latest collection when the publish step fails", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const first = await repo.saveCollection(c, run("first"), generatedMetadata(2));
    const failing = new PostgresMetadataRepository(t.pool, {
      schema: t.schema,
      hooks: {
        beforePublish: async (client) => {
          await (client as PoolClient).query("select 1/0");
        },
      },
    });

    await expect(failing.saveCollection(c, run("second"), generatedMetadata(5))).rejects.toMatchObject({ code: "QUERY_FAILED" });

    const reader = repo.forConnection(c);
    expect((await reader.getLatestCollection())?.id).toBe(first.id);
    expect((await reader.listSchemaObjects()).data).toHaveLength(2);
    const stray = await q("select count(*)::int as n from $S.schema_objects where connection_id = $1 and collection_id <> $2", [c, first.id]);
    expect(stray.rows[0].n).toBe(0); // the loaded rows were rolled back, not just hidden
  });

  it("loads in a bounded number of statements (no per-row round trips)", async () => {
    const c = await insertConnection(t.pool, t.schema);
    let statements = 0;
    const counting = new Proxy(t.pool, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(inner, innerProp) {
                if (innerProp === "query") {
                  return (...args: unknown[]) => {
                    statements += 1;
                    return (inner.query as (...a: unknown[]) => unknown)(...args);
                  };
                }
                const value = Reflect.get(inner, innerProp);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        if (prop === "query") {
          return (...args: unknown[]) => {
            statements += 1;
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Pool;
    const big = new PostgresMetadataRepository(counting, { schema: t.schema });

    await big.saveCollection(c, run("big"), generatedMetadata(1500)); // 1500 objects, 4500 columns, 1499 FKs

    expect(statements).toBeLessThan(40);
    const reader = repo.forConnection(c);
    expect((await reader.listSchemaObjects({ limit: 5000 })).data).toHaveLength(1500);
    expect((await reader.getColumns(["table:public.t10"])).data["table:public.t10"]).toHaveLength(3);
  });

  it("records a failed load with a pool of one connection instead of deadlocking on a second acquisition", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const single = new Pool({ connectionString: testDatabaseUrl, max: 1 });
    const solo = new PostgresMetadataRepository(single, { schema: t.schema });
    const duplicate = generatedMetadata(2);
    duplicate.objects.push({ ...duplicate.objects[0] });
    try {
      const outcome = await Promise.race([
        solo.saveCollection(c, run("solo"), duplicate).then(() => "saved", (e: { code?: string }) => e.code),
        new Promise((resolve) => setTimeout(() => resolve("HANG"), 8000)),
      ]);

      expect(outcome).toBe("QUERY_FAILED");
      const failed = await q("select status, error_code from $S.collections where connection_id = $1", [c]);
      expect(failed.rows).toEqual([{ status: "failed", error_code: "23505" }]);
    } finally {
      void single.end();
    }
  });

  it("leaves no running reservation behind when no connection can be acquired", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const broken = new Proxy(t.pool, {
      get(target, prop) {
        if (prop === "connect") {
          return async () => {
            throw new Error("pool exhausted");
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Pool;

    await expect(new PostgresMetadataRepository(broken, { schema: t.schema }).saveCollection(c, run("nope"), generatedMetadata(1))).rejects.toMatchObject({
      code: "QUERY_FAILED",
    });

    expect((await q("select count(*)::int as n from $S.collections where connection_id = $1", [c])).rows[0].n).toBe(0);
    await expect(repo.saveCollection(c, run("after"), generatedMetadata(1))).resolves.toBeDefined(); // not blocked
  });

  it("runs every multi-statement read on one REPEATABLE READ READ ONLY snapshot", async () => {
    const c = await insertConnection(t.pool, t.schema);
    await repo.saveCollection(c, run("snap"), generatedMetadata(6));
    const clients = new Map<unknown, string[]>();
    const direct: string[] = [];
    const spy = new Proxy(t.pool, {
      get(target, prop) {
        if (prop === "query") {
          return (text: string, ...rest: unknown[]) => {
            direct.push(String(text));
            return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
          };
        }
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            const log: string[] = [];
            clients.set({}, log); // one entry per acquisition (the pool reuses the same client object)
            return new Proxy(client, {
              get(inner, innerProp) {
                if (innerProp === "query") {
                  return (text: string, ...rest: unknown[]) => {
                    log.push(String(typeof text === "string" ? text : (text as { text: string }).text).trim().toLowerCase());
                    return (inner.query as (...a: unknown[]) => unknown)(text, ...rest);
                  };
                }
                const value = Reflect.get(inner, innerProp);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Pool;
    const reader = new PostgresMetadataRepository(spy, { schema: t.schema }).forConnection(c);

    await reader.getNeighborhood("table:public.t3", 2);
    await reader.getSchemaGraph("schema:public");
    await reader.getColumns(["table:public.t1"]);

    expect(direct).toEqual([]); // nothing ran outside a snapshot
    expect(clients.size).toBe(3); // one connection per call
    for (const log of clients.values()) {
      expect(log[0]).toBe("begin isolation level repeatable read read only");
      expect(log[log.length - 1]).toBe("commit");
      expect(log.length).toBeGreaterThan(3);
    }
  });

  it("rejects an embedding whose vector dimension differs from its model, and one that names another dimension", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const saved = await repo.saveCollection(c, run("emb"), generatedMetadata(1));
    const client = await t.pool.connect();
    try {
      await client.query(`set search_path = ${t.searchPath!.map((s) => `"${s}"`).join(", ")}`);
      await client.query("insert into embedding_models (id, provider, model_name, model_version, dimension, distance) values ('m3', 'test', 'm', '1', 3, 'cosine')");
      await client.query(
        "insert into search_documents (connection_id, object_key, collection_id, object_kind, schema_key, name, content_hash) values ($1, 'table:public.t0', $2, 'table', 'schema:public', 't0', decode(repeat('00', 32), 'hex'))",
        [c, saved.id],
      );
      const insert = (dimension: number, vector: string) =>
        client.query(
          "insert into embeddings (connection_id, object_key, model_id, dimension, content_hash, status, embedding) values ($1, 'table:public.t0', 'm3', $2, decode(repeat('00', 32), 'hex'), 'ready', $3::vector)",
          [c, dimension, vector],
        );

      await expect(insert(3, "[1,2,3,4]")).rejects.toMatchObject({ code: "23514" }); // vector_dims <> dimension
      await expect(insert(4, "[1,2,3,4]")).rejects.toMatchObject({ code: "23503" }); // (model, dimension) pair is not declared
      await expect(insert(3, "[1,2,3]")).resolves.toBeDefined();
    } finally {
      client.release();
    }
  });

  it("refuses to UPDATE overlay_history (append-only)", async () => {
    const c = await insertConnection(t.pool, t.schema);
    await q("insert into $S.overlay_history (connection_id, target_type, target_key, action, version, source) values ($1, 'object', 'table:x', 'create', 1, 'user')", [c]);

    await expect(q("update $S.overlay_history set action = 'update' where connection_id = $1", [c])).rejects.toThrow(/append-only/);
    expect((await q("select action from $S.overlay_history where connection_id = $1", [c])).rows[0].action).toBe("create");
  });

  it("keeps a favorite once per user/connection/object", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const user = (await q("insert into $S.users (login, display_name) values ($1, 'u') returning id", [`u${Date.now()}`])).rows[0].id;
    await q("insert into $S.user_favorites (user_id, connection_id, object_key) values ($1, $2, 'table:public.t')", [user, c]);

    await expect(q("insert into $S.user_favorites (user_id, connection_id, object_key) values ($1, $2, 'table:public.t')", [user, c])).rejects.toMatchObject({ code: "23505" });
  });
});

describe.skipIf(!hasTestDatabase)("collection retention (pruneCollections)", () => {
  let t: TestSchema;
  let repo: PostgresMetadataRepository;
  const q = (sql: string, params?: unknown[]) => t.pool.query(sql.replace(/\$S/g, `"${t.schema}"`), params);

  beforeAll(async () => {
    t = await migratedSchema();
    repo = new PostgresMetadataRepository(t.pool, { schema: t.schema });
  });
  afterAll(async () => {
    await t?.drop();
  });

  it("keeps the newest 30 succeeded collections plus pinned ones, never the latest", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const ids: string[] = []; // ids[0] is the newest
    for (let i = 0; i < 40; i += 1) {
      ids.push(await insertCollection(t.pool, t.schema, c, { status: "succeeded", publishedAgoHours: i, pinned: i === 35 || i === 38 }));
    }
    const other = await insertConnection(t.pool, t.schema);
    const othersOld = await insertCollection(t.pool, t.schema, other, { status: "succeeded", publishedAgoHours: 500 });
    await q("insert into $S.collected_schemas (connection_id, collection_id, schema_key, name) values ($1, $2, 's', 's')", [c, ids[39]]);

    const result = await repo.pruneCollections(c);

    expect(result).toMatchObject({ deletedSucceeded: 8, deletedFailed: 0 });
    const left = new Set((await q("select id from $S.collections where connection_id = $1", [c])).rows.map((r) => r.id));
    expect(left.size).toBe(32);
    expect(left.has(ids[0])).toBe(true); // latest
    expect(left.has(ids[29])).toBe(true); // 30th newest
    expect(left.has(ids[30])).toBe(false); // 31st newest, not pinned
    expect(left.has(ids[35])).toBe(true); // pinned
    expect(left.has(ids[38])).toBe(true); // pinned
    expect(left.has(ids[39])).toBe(false);
    expect((await q("select count(*)::int as n from $S.collected_schemas where collection_id = $1", [ids[39]])).rows[0].n).toBe(0); // cascade
    expect((await q("select 1 from $S.collections where id = $1", [othersOld])).rowCount).toBe(1); // other connection untouched
    expect(await repo.pruneCollections(c)).toMatchObject({ deletedSucceeded: 0 }); // idempotent
  });

  it("deletes failed collections after 7 days and leaves recent failures and running ones", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const latest = await insertCollection(t.pool, t.schema, c, { status: "succeeded" });
    const oldFailed = await insertCollection(t.pool, t.schema, c, { status: "failed", finishedAgoDays: 8 });
    const freshFailed = await insertCollection(t.pool, t.schema, c, { status: "failed", finishedAgoDays: 1 });
    const running = await insertCollection(t.pool, t.schema, c, { status: "running" });

    const result = await repo.pruneCollections(c);

    expect(result).toMatchObject({ deletedFailed: 1, deletedSucceeded: 0, abandonedRunning: 0 });
    const left = new Set((await q("select id from $S.collections where connection_id = $1", [c])).rows.map((r) => r.id));
    expect([...left].sort()).toEqual([latest, freshFailed, running].sort());
    expect(left.has(oldFailed)).toBe(false);
  });

  it("marks a running collection that has been stuck for hours as failed (ABANDONED) so the connection can collect again", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const stuck = await insertCollection(t.pool, t.schema, c, { status: "running", createdAgoHours: 12 });

    const result = await repo.pruneCollections(c);

    expect(result.abandonedRunning).toBe(1);
    const row = (await q("select status, error_code from $S.collections where id = $1", [stuck])).rows[0];
    expect(row).toEqual({ status: "failed", error_code: "ABANDONED" });
    await expect(repo.saveCollection(c, run("after-abandon"), generatedMetadata(1))).resolves.toBeDefined();
  });

  it("refuses a retention that could remove the latest collection", async () => {
    const c = await insertConnection(t.pool, t.schema);
    await expect(repo.pruneCollections(c, { keepSucceeded: 0 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
