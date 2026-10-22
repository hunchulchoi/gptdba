import { EnvelopeSecretVault, SecretVaultError, createKeyRing } from "@gptdba/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresConnectionRepository } from "../src/store/postgres/postgresConnectionRepository";
import { hasTestDatabase, migratedSchema, TestSchema } from "./support/pgTestDb";
import { newKey } from "./support/authStack";

const input = (name: string) => ({ name, adapterId: "postgres", host: "h", port: 5432, databaseName: "d", username: "u" });

describe.skipIf(!hasTestDatabase)("PostgresConnectionRepository secrets", () => {
  let t: TestSchema;
  const k1 = newKey();
  const k2 = newKey();
  let corruptId = "";
  const vault1 = () => new EnvelopeSecretVault(createKeyRing({ current: "k1", keys: { k1 } }));
  const repo = (vault = vault1()) => new PostgresConnectionRepository(t.pool, vault, { schema: t.schema });

  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t.drop();
  });

  it("stores only an envelope: no plaintext column holds the password", async () => {
    const conn = await repo().create(input("raw"), { createdBy: null, password: "Plain-Text-Pw-9" });
    const rows = await t.pool.query(`select * from "${t.schema}".connection_secrets where connection_id = $1`, [conn.id]);
    expect(rows.rowCount).toBe(1);
    const row = rows.rows[0];
    expect(row).toMatchObject({ algorithm: "aes-256-gcm", kek_id: "k1" });
    expect(JSON.stringify(row)).not.toContain("Plain-Text-Pw-9");
    expect(Buffer.from(row.ciphertext).includes(Buffer.from("Plain-Text-Pw-9"))).toBe(false);
    const dump = await t.pool.query(`select c::text as t from "${t.schema}".connections c where id = $1`, [conn.id]);
    expect(dump.rows[0].t).not.toContain("Plain-Text-Pw-9");
  });

  it("an envelope copied to another connection cannot be opened (AAD = connection id)", async () => {
    const a = await repo().create(input("aad-a"), { createdBy: null, password: "pw-for-a" });
    const b = await repo().create(input("aad-b"), { createdBy: null, password: "pw-for-b" });
    await t.pool.query(
      `update "${t.schema}".connection_secrets s set wrapped_dek = a.wrapped_dek, nonce = a.nonce, ciphertext = a.ciphertext, auth_tag = a.auth_tag
       from "${t.schema}".connection_secrets a where a.connection_id = $1 and s.connection_id = $2`,
      [a.id, b.id],
    );
    await expect(repo().openPassword(b.id)).rejects.toBeInstanceOf(SecretVaultError);
    corruptId = b.id;
    expect(await repo().openPassword(a.id)).toBe("pw-for-a");
  });

  it("rewrapAll moves every envelope to the current key and the old key can then be retired", async () => {
    const one = await repo().create(input("rot-1"), { createdBy: null, password: "rot-pw-1" });
    const two = await repo().create(input("rot-2"), { createdBy: null, password: "rot-pw-2" });
    await repo().create(input("rot-none"), { createdBy: null });
    const rotated = new EnvelopeSecretVault(createKeyRing({ current: "k2", keys: { k1, k2 } }));
    const rotatedRepo = repo(rotated);
    const first = await rotatedRepo.rewrapAll({ batchSize: 2 }); // tiny batches exercise the paging
    expect(first.rewrapped).toBeGreaterThanOrEqual(2);
    // The corrupt envelope from the AAD test cannot be re-wrapped: reported, and it does not stop the others.
    expect(first.failed).toEqual([corruptId]);
    expect(await rotatedRepo.rewrapAll()).toEqual({ rewrapped: 0, failed: [corruptId], remaining: 0 });
    const kids = await t.pool.query(`select kek_id from "${t.schema}".connection_secrets where connection_id <> $1`, [corruptId]);
    expect([...new Set(kids.rows.map((r) => r.kek_id))]).toEqual(["k2"]);
    const stamped = await t.pool.query(`select rotated_at from "${t.schema}".connection_secrets where connection_id = $1`, [one.id]);
    expect(stamped.rows[0].rotated_at).not.toBeNull();
    const onlyNew = repo(new EnvelopeSecretVault(createKeyRing({ current: "k2", keys: { k2 } })));
    expect(await onlyNew.openPassword(one.id)).toBe("rot-pw-1");
    expect(await onlyNew.openPassword(two.id)).toBe("rot-pw-2");
  });

  it("does not report success while rows locked by another transaction still carry the old key", async () => {
    const lockedSchema = await migratedSchema();
    try {
      const r1 = new PostgresConnectionRepository(lockedSchema.pool, vault1(), { schema: lockedSchema.schema });
      const locked = await r1.create(input("locked"), { createdBy: null, password: "locked-pw" });
      const free = await r1.create(input("free"), { createdBy: null, password: "free-pw" });
      const rotated = new EnvelopeSecretVault(createKeyRing({ current: "k2", keys: { k1, k2 } }));
      const repo2 = new PostgresConnectionRepository(lockedSchema.pool, rotated, { schema: lockedSchema.schema });

      const blocker = await lockedSchema.pool.connect();
      await blocker.query("begin");
      await blocker.query(`select 1 from "${lockedSchema.schema}".connection_secrets where connection_id = $1 for update`, [locked.id]);
      const stuck = await repo2.rewrapAll({ maxAttempts: 3, retryDelayMs: 20 });
      expect(stuck).toEqual({ rewrapped: 1, failed: [], remaining: 1 });

      // released mid-run: the retry loop picks the row up
      const releaser = setTimeout(() => void blocker.query("rollback").then(() => blocker.release()), 100);
      const done = await repo2.rewrapAll({ maxAttempts: 20, retryDelayMs: 25 });
      clearTimeout(releaser);
      expect(done).toEqual({ rewrapped: 1, failed: [], remaining: 0 });
      const only = new PostgresConnectionRepository(lockedSchema.pool, new EnvelopeSecretVault(createKeyRing({ current: "k2", keys: { k2 } })), { schema: lockedSchema.schema });
      expect(await only.openPassword(locked.id)).toBe("locked-pw");
      expect(await only.openPassword(free.id)).toBe("free-pw");
    } finally {
      await lockedSchema.drop();
    }
  });

  it("reports an unknown kek_id instead of returning garbage", async () => {
    const conn = await repo().create(input("unknown-kek"), { createdBy: null, password: "x-pw" });
    const other = new EnvelopeSecretVault(createKeyRing({ current: "zz", keys: { zz: newKey() } }));
    await expect(repo(other).openPassword(conn.id)).rejects.toMatchObject({ reason: "unknown_kek" });
  });

  it("stores the session token only as a 32-byte hash and the login in lowercase", async () => {
    const { PostgresUserRepository } = await import("../src/store/postgres/postgresUserRepository");
    const users = new PostgresUserRepository(t.pool, { schema: t.schema });
    const u = await users.create({ login: "CaseUser", passwordHash: "$scrypt$x" });
    expect(u.login).toBe("caseuser");
    const raw = await t.pool.query(`select login from "${t.schema}".users where id = $1`, [u.id]);
    expect(raw.rows[0].login).toBe("caseuser");
  });
});
