import { afterAll, describe, expect, it } from "vitest";
import { describeAuditStoreContract } from "@gptdba/core/testing";
import { PostgresAuditStore } from "../src/store/postgres/postgresAuditStore";
import { hasTestDatabase, migratedSchema } from "./support/pgTestDb";

describeAuditStoreContract(
  "postgres",
  async () => {
    const t = await migratedSchema();
    return { store: new PostgresAuditStore(t.pool, { schema: t.schema }), cleanup: () => t.drop() };
  },
  !hasTestDatabase,
);

describe.skipIf(!hasTestDatabase)("audit_log is append-only (GPTWEB-31 §2)", () => {
  const event = { at: "2026-10-22T09:00:00.000Z", action: "object.view", category: "read" as const, outcome: "success" as const, actor: { userId: null, login: "alice", authMethod: "password" as const }, method: "GET", route: "/x", status: 200 };
  let t: Awaited<ReturnType<typeof migratedSchema>>;
  const table = () => `"${t.schema}".audit_log`;
  const setup = async () => {
    t = await migratedSchema();
    await new PostgresAuditStore(t.pool, { schema: t.schema }).append([event, { ...event, at: "2026-01-01T00:00:00.000Z" }]);
  };
  afterAll(async () => t?.drop());

  it("has an index for the case-insensitive login filter (no full scan when searching by login)", async () => {
    if (!t) await setup();
    const { rows } = await t.pool.query(`select indexdef from pg_indexes where schemaname = $1 and tablename = 'audit_log'`, [t.schema]);
    expect(rows.map((r: { indexdef: string }) => r.indexdef).some((d: string) => /lower\(actor_login\)/.test(d))).toBe(true);
  });

  it("the application pool cannot update, delete or truncate rows", async () => {
    if (!t) await setup();
    await expect(t.pool.query(`update ${table()} set action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`update ${table()} set actor_login = null where id = 1`)).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`delete from ${table()}`)).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`delete from ${table()} where id = 1`)).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`truncate ${table()}`)).rejects.toThrow(/append-only/);
    expect((await t.pool.query(`select count(*)::int as n from ${table()}`)).rows[0].n).toBe(2);
  });

  it("the purge switch does not leak out of the purge function (set per transaction, reset by the function)", async () => {
    const store = new PostgresAuditStore(t.pool, { schema: t.schema });
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query(`select "${t.schema}".audit_purge('2026-06-01T00:00:00Z'::timestamptz, 10)`);
      await expect(client.query(`delete from ${table()}`)).rejects.toThrow(/append-only/);
      await client.query("rollback");
    } finally {
      client.release();
    }
    expect(await store.purgeBefore("2026-06-01T00:00:00.000Z")).toBe(1);
    expect((await t.pool.query(`select count(*)::int as n from ${table()}`)).rows[0].n).toBe(1);
  });
});
