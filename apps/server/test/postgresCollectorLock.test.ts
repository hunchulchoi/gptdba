import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresCollectorLock } from "../src/store/postgres/postgresCollectorLock";
import { hasTestDatabase, randomSchemaName, testDatabaseUrl } from "./support/pgTestDb";

describe.skipIf(!hasTestDatabase)("PostgresCollectorLock (session advisory lock)", () => {
  const pools: Pool[] = [];
  const pool = () => {
    const p = new Pool({ connectionString: testDatabaseUrl, max: 3 });
    pools.push(p);
    return p;
  };
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((p) => p.end().catch(() => undefined)));
  });

  it("is exclusive per schema and can be taken again after release", async () => {
    const schema = randomSchemaName();
    const a = new PostgresCollectorLock(pool(), { schema });
    const b = new PostgresCollectorLock(pool(), { schema });
    expect(await a.tryAcquire()).toBe(true);
    expect(await a.tryAcquire()).toBe(true); // idempotent for the holder
    expect(await b.tryAcquire()).toBe(false);
    await a.release();
    expect(await b.tryAcquire()).toBe(true);
    await b.release();
  });

  it("does not collide across schemas", async () => {
    const a = new PostgresCollectorLock(pool(), { schema: randomSchemaName() });
    const b = new PostgresCollectorLock(pool(), { schema: randomSchemaName() });
    expect(await a.tryAcquire()).toBe(true);
    expect(await b.tryAcquire()).toBe(true);
    await a.release();
    await b.release();
  });

  it("is freed when the holder's session dies, and reports the loss", async () => {
    const schema = randomSchemaName();
    const holderPool = pool();
    const a = new PostgresCollectorLock(holderPool, { schema, heartbeatMs: 20 });
    let lost = 0;
    a.onLost(() => void (lost += 1));
    expect(await a.tryAcquire()).toBe(true);
    // kill the session from outside
    const killer = pool();
    await killer.query("select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid() and objid = hashtext($1)", [schema]);
    const deadline = Date.now() + 3000;
    while (lost === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(lost).toBe(1);
    const b = new PostgresCollectorLock(pool(), { schema });
    expect(await b.tryAcquire()).toBe(true);
    await b.release();
  });
});
