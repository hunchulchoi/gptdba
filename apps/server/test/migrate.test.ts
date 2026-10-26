import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MigrationChecksumError,
  MigrationPreflightError,
  createApplicationPool,
  expectedSchemaVersion,
  readSchemaVersion,
  runMigrations,
} from "../src/store/postgres/migrate";
import { TestSchema, freshSchema, hasTestDatabase, migratedSchema } from "./support/pgTestDb";

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gptdba-mig-"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

describe.skipIf(!hasTestDatabase)("migration runner (PostgreSQL)", () => {
  const cleanups: TestSchema[] = [];
  const fresh = async (): Promise<TestSchema> => {
    const t = await freshSchema();
    cleanups.push(t);
    return t;
  };
  afterAll(async () => {
    await Promise.all(cleanups.map((t) => t.drop()));
  });

  it("migrates an empty database to the latest version and records name, checksum, duration and app version", async () => {
    const t = await fresh();
    const result = await runMigrations(t.pool, { schema: t.schema, appVersion: "9.9.9" });

    expect(result.current).toBe(expectedSchemaVersion());
    expect(result.applied).toEqual(Array.from({ length: result.current }, (_, i) => i + 1));
    expect(result.searchPath[0]).toBe(t.schema);
    expect(result.searchPath).not.toContain("pg_catalog"); // implicit and first, see the hijack test
    const rows = await t.pool.query(
      `select version, name, octet_length(checksum) as len, duration_ms, app_version from "${t.schema}".schema_migrations order by version`,
    );
    expect(rows.rows[0]).toMatchObject({ version: 1, name: "init", len: 32, app_version: "9.9.9" });
    expect(Number(rows.rows[0].duration_ms)).toBeGreaterThanOrEqual(0);
    expect(await readSchemaVersion(t.pool, t.schema)).toBe(result.current);
  });

  it("is idempotent: a second run applies nothing", async () => {
    const t = await fresh();
    await runMigrations(t.pool, { schema: t.schema });
    const second = await runMigrations(t.pool, { schema: t.schema });

    expect(second.applied).toEqual([]);
    expect(second.current).toBe(expectedSchemaVersion());
  });

  it("serializes two concurrent runs: every version is applied exactly once", async () => {
    const t = await fresh();
    const [a, b] = await Promise.all([runMigrations(t.pool, { schema: t.schema }), runMigrations(t.pool, { schema: t.schema })]);

    expect([...a.applied, ...b.applied].sort((x, y) => x - y)).toEqual(Array.from({ length: expectedSchemaVersion() }, (_, i) => i + 1));
    const rows = await t.pool.query(`select count(*)::int as n from "${t.schema}".schema_migrations`);
    expect(rows.rows[0].n).toBe(expectedSchemaVersion());
  });

  it("leaves the version and tables unchanged when a statement in the middle of a file fails", async () => {
    const t = await fresh();
    const dir = dirWith({
      "0001_ok.sql": "create table keep_me (id int primary key);",
      "0002_bad.sql": "create table half_done (id int); insert into half_done values (1); select 1/0;",
    });

    await expect(runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] })).rejects.toThrow();

    expect(await readSchemaVersion(t.pool, t.schema)).toBe(1);
    const tables = await t.pool.query("select table_name from information_schema.tables where table_schema = $1", [t.schema]);
    expect(tables.rows.map((r) => r.table_name).sort()).toEqual(["keep_me", "schema_migrations"]);
  });

  it("recovers after a failed migration: the lock is released, the failed version is not recorded, and the corrected file plus later files apply on the next run", async () => {
    // GPTWEB-12: the failure itself is covered above; this is the operator's next step (fix the file, run again).
    const t = await fresh();
    const failing = dirWith({
      "0001_ok.sql": "create table keep_me (id int primary key);",
      "0002_bad.sql": "create table half_done (id int); select 1/0;",
    });
    await expect(runMigrations(t.pool, { schema: t.schema, migrationsDir: failing, requiredExtensions: [] })).rejects.toThrow();
    const recorded = await t.pool.query(`select version from "${t.schema}".schema_migrations order by version`);
    expect(recorded.rows.map((r) => Number(r.version))).toEqual([1]);

    const fixed = dirWith({
      "0001_ok.sql": "create table keep_me (id int primary key);",
      "0002_bad.sql": "create table half_done (id int primary key);",
      "0003_next.sql": "create table after_fix (id int primary key);",
    });
    const result = await runMigrations(t.pool, { schema: t.schema, migrationsDir: fixed, requiredExtensions: [] });

    expect(result.applied).toEqual([2, 3]);
    expect(await readSchemaVersion(t.pool, t.schema)).toBe(3);
    const tables = await t.pool.query("select table_name from information_schema.tables where table_schema = $1 order by table_name", [t.schema]);
    expect(tables.rows.map((r) => r.table_name)).toEqual(["after_fix", "half_done", "keep_me", "schema_migrations"]);
  });

  it("refuses to run when an applied file was changed (checksum mismatch) and applies nothing new", async () => {
    const t = await fresh();
    const dir = dirWith({ "0001_a.sql": "create table a (id int);" });
    await runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] });
    writeFileSync(join(dir, "0001_a.sql"), "create table a (id int, tampered int);");
    writeFileSync(join(dir, "0002_b.sql"), "create table b (id int);");

    await expect(runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] })).rejects.toBeInstanceOf(
      MigrationChecksumError,
    );
    expect(await readSchemaVersion(t.pool, t.schema)).toBe(1);
  });

  it("refuses a database that is ahead of the code (applied version without a file)", async () => {
    const t = await fresh();
    const dir = dirWith({ "0001_a.sql": "select 1;", "0002_b.sql": "select 1;" });
    await runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] });

    await expect(
      runMigrations(t.pool, { schema: t.schema, migrationsDir: dirWith({ "0001_a.sql": "select 1;" }), requiredExtensions: [] }),
    ).rejects.toThrow(/ahead|newer/i);
  });

  it("fails preflight naming the missing extension, creates nothing, and does not leak the connection string", async () => {
    const t = await fresh();
    const error = await runMigrations(t.pool, {
      schema: t.schema,
      requiredExtensions: [{ name: "gptdba_fake_ext" }],
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationPreflightError);
    expect((error as MigrationPreflightError).message).toContain("gptdba_fake_ext");
    expect((error as MigrationPreflightError).message).toContain("CREATE EXTENSION gptdba_fake_ext");
    expect((error as MigrationPreflightError).missingExtension).toBe("gptdba_fake_ext");
    expect((error as Error).message).not.toContain(process.env.GPTDBA_TEST_DATABASE_URL!);
    expect(await readSchemaVersion(t.pool, t.schema)).toBeNull();
    const created = await t.pool.query("select 1 from pg_namespace where nspname = $1", [t.schema]);
    expect(created.rowCount).toBe(0);
  });

  it("fails preflight when an extension is older than required", async () => {
    const t = await fresh();
    await expect(
      runMigrations(t.pool, { schema: t.schema, requiredExtensions: [{ name: "pg_trgm", minVersion: "99.0" }] }),
    ).rejects.toMatchObject({ code: "MIGRATION_PREFLIGHT", message: expect.stringContaining("pg_trgm") });
  });

  it("runs a -- gptdba:no-transaction file outside a transaction (create index concurrently)", async () => {
    const t = await fresh();
    const dir = dirWith({
      "0001_t.sql": "create table t (a int);",
      "0002_idx.sql": "-- gptdba:no-transaction\ncreate index concurrently t_a_idx on t (a);",
    });
    const result = await runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] });

    expect(result.applied).toEqual([1, 2]);
    const idx = await t.pool.query("select 1 from pg_indexes where schemaname = $1 and indexname = 't_a_idx'", [t.schema]);
    expect(idx.rowCount).toBe(1);
  });

  it("resolves built-in names from pg_catalog even if the app schema holds a shadowing function (search_path hijack)", async () => {
    const t = await fresh();
    // The app schema pre-exists and contains a hostile now(); the migration's `default now()` must still bind pg_catalog.now().
    await t.pool.query(`create schema "${t.schema}"`);
    await t.pool.query(`create function "${t.schema}".now() returns timestamptz language sql as $$ select timestamptz '1999-01-01' $$`);
    const dir = dirWith({ "0001_t.sql": "create table t (a timestamptz not null default now()); insert into t default values;" });

    await runMigrations(t.pool, { schema: t.schema, migrationsDir: dir, requiredExtensions: [] });

    const row = await t.pool.query(`select extract(year from a)::int as y from "${t.schema}".t`);
    expect(row.rows[0].y).not.toBe(1999);
  });

  it("gives the runtime pool the same search_path (app schema, extension schemas; pg_catalog implicitly first)", async () => {
    const t = await fresh();
    const result = await runMigrations(t.pool, { schema: t.schema });
    const pool = await createApplicationPool(process.env.GPTDBA_TEST_DATABASE_URL!, { schema: t.schema, max: 1 });
    try {
      const effective = await pool.query("select current_schemas(true)::text[] as s");
      expect(effective.rows[0].s[0]).toBe("pg_catalog");
      const shown = await pool.query("show search_path");
      expect(shown.rows[0].search_path.replace(/"/g, "").split(/,\s*/)).toEqual(result.searchPath);
    } finally {
      await pool.end();
    }
  });

  it("reports no schema as null", async () => {
    const t = await fresh();
    expect(await readSchemaVersion(t.pool, t.schema)).toBeNull();
  });
});

describe.skipIf(!hasTestDatabase)("v1 schema objects", () => {
  let t: TestSchema;
  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });

  it("creates every table of the v1 design plus user_favorites", async () => {
    const rows = await t.pool.query("select table_name from information_schema.tables where table_schema = $1 order by 1", [t.schema]);
    expect(rows.rows.map((r) => r.table_name)).toEqual(
      [
        "ai_classification_usage", "ai_classifications", "api_tokens", "audit_log", "collected_schemas", "collections", "column_overlays", "columns", "connection_permissions", "connection_secrets",
        "connections", "diagrams", "embedding_models", "embeddings", "env_comparisons", "foreign_keys", "glossary_domains", "glossary_meta", "glossary_terms", "glossary_words", "indexes", "naming_exceptions", "object_dependencies", "object_overlays",
        "overlay_history", "primary_keys", "schema_migrations", "schema_objects", "search_documents", "search_index_state", "sessions",
        "source_evidence", "user_favorites", "users", "virtual_relations", "webauthn_challenges", "webauthn_credentials",
      ].sort(),
    );
  });
});

describe.skipIf(!hasTestDatabase)("migration 0008: sensitive column decisions (GPTWEB-29)", () => {
  it("moves existing personal_info=true overlays to confirmed/other and leaves the others undecided", async () => {
    const { copyFileSync, readdirSync } = await import("node:fs");
    const { bundledMigrationsDir } = await import("../src/store/postgres/migrate");
    const t = await freshSchema();
    try {
      const upTo7 = mkdtempSync(join(tmpdir(), "gptdba-mig7-"));
      for (const file of readdirSync(bundledMigrationsDir()).filter((name) => /^000[1-7]_/.test(name))) {
        copyFileSync(join(bundledMigrationsDir(), file), join(upTo7, file));
      }
      await runMigrations(t.pool, { schema: t.schema, migrationsDir: upTo7 });
      const conn = await t.pool.query(
        `insert into "${t.schema}".connections (name, adapter_id, host, port, database_name, username) values ('c', 'postgres', 'h', 5432, 'd', 'u') returning id`,
      );
      const cid = conn.rows[0].id as string;
      const user = await t.pool.query(`insert into "${t.schema}".users (login, display_name) values ('editor', 'Editor') returning id`);
      await t.pool.query(
        `insert into "${t.schema}".column_overlays (connection_id, column_key, object_key, personal_info, updated_by) values
           ($1, 'column:a.t.pii', 'table:a.t', true, $2), ($1, 'column:a.t.plain', 'table:a.t', false, $2)`,
        [cid, user.rows[0].id],
      );

      const result = await runMigrations(t.pool, { schema: t.schema });
      expect(result.applied[0]).toBe(8);

      const rows = await t.pool.query(
        `select column_key, personal_info, sensitive_status, sensitive_category, sensitive_decided_by, sensitive_decided_at is not null as decided from "${t.schema}".column_overlays order by column_key`,
      );
      expect(rows.rows).toEqual([
        { column_key: "column:a.t.pii", personal_info: true, sensitive_status: "confirmed", sensitive_category: "other", sensitive_decided_by: user.rows[0].id, decided: true },
        { column_key: "column:a.t.plain", personal_info: false, sensitive_status: null, sensitive_category: null, sensitive_decided_by: null, decided: false },
      ]);
      await expect(
        t.pool.query(`update "${t.schema}".column_overlays set sensitive_status = 'confirmed', sensitive_category = null where column_key = 'column:a.t.plain'`),
      ).rejects.toThrow();
      await expect(
        t.pool.query(`update "${t.schema}".column_overlays set sensitive_status = 'maybe', sensitive_category = 'other' where column_key = 'column:a.t.plain'`),
      ).rejects.toThrow();
    } finally {
      await t.drop();
    }
  });
});

describe.skipIf(!hasTestDatabase)("migration 0009: glossary and naming exceptions (GPTWEB-28)", () => {
  let t: TestSchema;
  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });
  const q = (sql: string, values: unknown[] = []) => t.pool.query(sql.replaceAll("$S", `"${t.schema}"`), values);

  it("starts the glossary at version 0 in a single meta row", async () => {
    expect((await q("select glossary_version::int as v from $S.glossary_meta")).rows).toEqual([{ v: 0 }]);
    await expect(q("insert into $S.glossary_meta (id, glossary_version) values (false, 1)")).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.glossary_meta (glossary_version) values (1)")).rejects.toMatchObject({ code: "23505" });
  });

  it("keeps words unique by name and by upper-case abbreviation", async () => {
    await q("insert into $S.glossary_words (name, abbreviation) values ('고객', 'CUST')");
    await expect(q("insert into $S.glossary_words (name, abbreviation) values ('고객', 'OTHER')")).rejects.toMatchObject({ code: "23505" });
    await expect(q("insert into $S.glossary_words (name, abbreviation) values ('손님', 'CUST')")).rejects.toMatchObject({ code: "23505" });
    await expect(q("insert into $S.glossary_words (name, abbreviation) values ('소문자', 'cust')")).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.glossary_words (name, abbreviation) values ('밑줄', 'A_B')")).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps terms unique by name and column name and sets a deleted domain to null", async () => {
    const domain = (await q("insert into $S.glossary_domains (name, data_type, length) values ('번호V20', 'varchar', 20) returning id")).rows[0].id;
    const word = (await q("select id from $S.glossary_words where name = '고객'")).rows[0].id;
    await q("insert into $S.glossary_terms (name, column_name, word_ids, domain_id) values ('고객번호', 'CUST_NO', $1, $2)", [[word], domain]);
    await expect(q("insert into $S.glossary_terms (name, column_name, word_ids) values ('고객번호', 'X', $1)", [[word]])).rejects.toMatchObject({ code: "23505" });
    await expect(q("insert into $S.glossary_terms (name, column_name, word_ids) values ('다른', 'CUST_NO', $1)", [[word]])).rejects.toMatchObject({ code: "23505" });
    await expect(q("insert into $S.glossary_terms (name, column_name, word_ids) values ('빈', 'EMPTY', '{}')")).rejects.toMatchObject({ code: "23514" });
    await q("delete from $S.glossary_domains where id = $1", [domain]);
    expect((await q("select domain_id from $S.glossary_terms where name = '고객번호'")).rows).toEqual([{ domain_id: null }]);
  });

  it("naming exceptions: unique per (connection, column, rule), cascade with the connection, approver set null", async () => {
    const conn = (await q("insert into $S.connections (name, adapter_id, host, port, database_name, username) values ('n', 'postgres', 'h', 5432, 'd', 'u') returning id")).rows[0].id;
    const user = (await q("insert into $S.users (login, display_name) values ('approver', 'A') returning id")).rows[0].id;
    await q("insert into $S.naming_exceptions (connection_id, column_id, rule, reason, approved_by) values ($1, 'c1', 'UNKNOWN_WORD', 'r', $2)", [conn, user]);
    await expect(q("insert into $S.naming_exceptions (connection_id, column_id, rule, reason) values ($1, 'c1', 'UNKNOWN_WORD', 'r2')", [conn])).rejects.toMatchObject({ code: "23505" });
    await expect(q("insert into $S.naming_exceptions (connection_id, column_id, rule, reason) values ($1, 'c1', 'NOPE', 'r')", [conn])).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.naming_exceptions (connection_id, column_id, rule, reason) values ($1, 'c2', 'UNKNOWN_WORD', '')", [conn])).rejects.toMatchObject({ code: "23514" });
    await q("delete from $S.users where id = $1", [user]);
    expect((await q("select approved_by from $S.naming_exceptions")).rows).toEqual([{ approved_by: null }]);
    await q("delete from $S.connections where id = $1", [conn]);
    expect((await q("select count(*)::int as n from $S.naming_exceptions")).rows).toEqual([{ n: 0 }]);
  });
});

describe.skipIf(!hasTestDatabase)("migration 0010: source evidence (GPTWEB-32)", () => {
  let t: TestSchema;
  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });
  const q = (sql: string, values: unknown[] = []) => t.pool.query(sql.replaceAll("$S", `"${t.schema}"`), values);
  const insert = "insert into $S.source_evidence (connection_id, object_id, collection_id, status, source_hash, extractor_version, evidence, extracted_by) values ($1, $2, gen_random_uuid(), $3, $4, $5, $6::jsonb, $7)";

  it("is applied (version 10)", async () => {
    expect((await q("select count(*)::int as n from $S.schema_migrations where version = 10")).rows).toEqual([{ n: 1 }]);
  });

  it("is unique per (connection, object), validates status, hash and version, and cascades with the connection", async () => {
    const conn = (await q("insert into $S.connections (name, adapter_id, host, port, database_name, username) values ('e', 'postgres', 'h', 5432, 'd', 'u') returning id")).rows[0].id;
    const hash = "b".repeat(64);
    await q(insert, [conn, "view:a.v", "complete", hash, 1, "{}", null]);
    await expect(q(insert, [conn, "view:a.v", "complete", hash, 1, "{}", null])).rejects.toMatchObject({ code: "23505" });
    await expect(q(insert, [conn, "view:a.w", "maybe", hash, 1, "{}", null])).rejects.toMatchObject({ code: "23514" });
    await expect(q(insert, [conn, "view:a.w", "complete", "xyz", 1, "{}", null])).rejects.toMatchObject({ code: "23514" });
    await expect(q(insert, [conn, "view:a.w", "complete", hash, 0, "{}", null])).rejects.toMatchObject({ code: "23514" });
    await expect(q(insert, [conn, "view:a.w", "complete", hash, 1, "[]", null])).rejects.toMatchObject({ code: "23514" });
    await q(insert, [conn, "table:a.t", "no_source", null, 1, "{}", null]);
    await q("delete from $S.connections where id = $1", [conn]);
    expect((await q("select count(*)::int as n from $S.source_evidence")).rows).toEqual([{ n: 0 }]);
  });

  it("keeps the evidence when its author is deleted", async () => {
    const conn = (await q("insert into $S.connections (name, adapter_id, host, port, database_name, username) values ('e2', 'postgres', 'h', 5432, 'd', 'u') returning id")).rows[0].id;
    const user = (await q("insert into $S.users (login, display_name) values ('extractor', 'E') returning id")).rows[0].id;
    await q(insert, [conn, "view:a.v", "complete", null, 1, "{}", user]);
    await q("delete from $S.users where id = $1", [user]);
    expect((await q("select extracted_by from $S.source_evidence where connection_id = $1", [conn])).rows).toEqual([{ extracted_by: null }]);
  });
});

describe.skipIf(!hasTestDatabase)("migration 0011: AI classifications (GPTWEB-33)", () => {
  let t: TestSchema;
  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });
  const q = (sql: string, values: unknown[] = []) => t.pool.query(sql.replaceAll("$S", `"${t.schema}"`), values);
  const connection = async () => (await q("insert into $S.connections (name, adapter_id, host, port, database_name, username) values ($1, 'postgres', 'h', 5432, 'd', 'u') returning id", [`c${Math.random()}`])).rows[0].id as string;
  const insert = "insert into $S.ai_classifications (connection_id, object_id, status, stage) values ($1, $2, $3, $4)";

  it("is applied (version 11)", async () => {
    expect((await q("select count(*)::int as n from $S.schema_migrations where version = 11")).rows).toEqual([{ n: 1 }]);
  });

  it("is unique per (connection, object), validates status, stage, role, confidence and hashes", async () => {
    const cid = await connection();
    await q(insert, [cid, "table:public.a", "pending", 1]);
    await expect(q(insert, [cid, "table:public.a", "pending", 1])).rejects.toMatchObject({ code: "23505" });
    await expect(q(insert, [cid, "table:public.b", "done", 1])).rejects.toMatchObject({ code: "23514" });
    await expect(q(insert, [cid, "table:public.b", "pending", 4])).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.ai_classifications (connection_id, object_id, status, stage, role) values ($1, 'x', 'recommended', 1, 'boss')", [cid])).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.ai_classifications (connection_id, object_id, status, stage, confidence) values ($1, 'x', 'recommended', 1, 1.5)", [cid])).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.ai_classifications (connection_id, object_id, status, stage, input_hash) values ($1, 'x', 'recommended', 1, 'nothex')", [cid])).rejects.toMatchObject({ code: "23514" });
    await expect(q("insert into $S.ai_classifications (connection_id, object_id, status, stage, decision) values ($1, 'x', 'recommended', 1, 'accepted')", [cid])).rejects.toMatchObject({ code: "23514" }); // a decision needs its time
    await expect(q(insert, [cid, "", "pending", 1])).rejects.toMatchObject({ code: "23514" });
  });

  it("cascades with the connection and nulls the deciding user", async () => {
    const cid = await connection();
    const user = (await q("insert into $S.users (login, display_name) values ('decider', 'D') returning id")).rows[0].id;
    await q("insert into $S.ai_classifications (connection_id, object_id, status, stage, decision, decided_at, decided_by) values ($1, 'x', 'recommended', 1, 'accepted', now(), $2)", [cid, user]);
    await q("delete from $S.users where id = $1", [user]);
    expect((await q("select decision, decided_by from $S.ai_classifications where connection_id = $1", [cid])).rows).toEqual([{ decision: "accepted", decided_by: null }]);
    await q("delete from $S.connections where id = $1", [cid]);
    expect((await q("select count(*)::int as n from $S.ai_classifications where connection_id = $1", [cid])).rows).toEqual([{ n: 0 }]);
  });
});

describe.skipIf(!hasTestDatabase)("migration 0012: AI classification cost control (GPTWEB-34)", () => {
  let t: TestSchema;
  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });
  const q = (sql: string, values: unknown[] = []) => t.pool.query(sql.replaceAll("$S", `"${t.schema}"`), values);
  const connection = async () => (await q("insert into $S.connections (name, adapter_id, host, port, database_name, username) values ($1, 'postgres', 'h', 5432, 'd', 'u') returning id", [`c${Math.random()}`])).rows[0].id as string;
  const usage = "insert into $S.ai_classification_usage (connection_id, day, model, outcome, reason) values ($1, current_date, 'm', $2, $3)";

  it("is the latest schema version", async () => {
    expect((await q("select max(version)::int as v from $S.schema_migrations")).rows).toEqual([{ v: 12 }]);
  });

  it("adds a hold reason and the verified collection to classification rows, validating the reason", async () => {
    const cid = await connection();
    await q("insert into $S.ai_classifications (connection_id, object_id, status, stage, hold_reason, checked_collection) values ($1, 'x', 'pending', 1, 'OBJECT_TOO_LARGE', 'c1')", [cid]);
    await expect(q("insert into $S.ai_classifications (connection_id, object_id, status, stage, hold_reason) values ($1, 'y', 'pending', 1, 'too big, sorry')", [cid])).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps one counter row per (connection, day, model, outcome, reason) and validates outcome and reason", async () => {
    const cid = await connection();
    await q(usage, [cid, "call", ""]);
    await expect(q(usage, [cid, "call", ""])).rejects.toMatchObject({ code: "23505" });
    await q(usage, [cid, "held", "DAILY_BUDGET"]);
    await expect(q(usage, [cid, "bogus", ""])).rejects.toMatchObject({ code: "23514" });
    await expect(q(usage, [cid, "held", "free text with spaces"])).rejects.toMatchObject({ code: "23514" });
    expect((await q("select requests::int as r, cost from $S.ai_classification_usage where connection_id = $1 and outcome = 'call'", [cid])).rows).toEqual([{ r: 0, cost: null }]);
  });
});
