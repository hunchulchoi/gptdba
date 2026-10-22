/**
 * Backup/restore rehearsal (docs/runbooks/backup-restore.md). Creates a THROWAWAY schema `gptdba_test_<hex>` in the
 * database of DATABASE_URL, fills it through the repositories, dumps it with `pg_dump -Fc -n`, renames the original away,
 * restores the dump under the original name, compares migrations and row counts, runs a health/read smoke test and
 * drops everything. It never touches the real `gptdba` schema.
 *
 *   PG_BIN=/opt/homebrew/opt/libpq/bin npx tsx --env-file=../../.env scripts/rehearse-backup-restore.ts
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { sanitizeErrorMessage } from "@gptdba/core";
import { pgDumpArgs, pgRestoreArgs, pgToolEnv, runPgTool } from "../src/store/postgres/pgTools";
import { runMigrations } from "../src/store/postgres/migrate";
import { PostgresDiagramRepository } from "../src/store/postgres/postgresDiagramRepository";
import { PostgresFavoriteRepository } from "../src/store/postgres/postgresFavoriteRepository";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { createPostgresSchemaVersionCheck } from "../src/store/postgres/schemaVersionCheck";
import { buildServer } from "../src/server";

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("DATABASE_URL is required");
}
const toolEnv = pgToolEnv(url);
const secrets = [toolEnv.PGPASSWORD ?? "", url].filter(Boolean);
const database = toolEnv.PGDATABASE as string;
const bin = (name: string): string => (process.env.PG_BIN ? path.join(process.env.PG_BIN, name) : name);
const schema = `gptdba_test_${randomBytes(6).toString("hex")}`;
const source = `${schema}_src`;
const q = (s: string): string => `"${s}"`;

async function counts(pool: Pool, name: string): Promise<Record<string, number>> {
  const tables = await pool.query(`select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE' order by 1`, [name]);
  const result: Record<string, number> = {};
  for (const { table_name } of tables.rows as { table_name: string }[]) {
    result[table_name] = Number((await pool.query(`select count(*)::int as n from ${q(name)}.${q(table_name)}`)).rows[0].n);
  }
  return result;
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 4 });
  const dir = mkdtempSync(path.join(tmpdir(), "gptdba-rehearsal-"));
  const dump = path.join(dir, "gptdba.dump");
  const log: Record<string, unknown> = { schema };
  try {
    const t0 = Date.now();
    const migrated = await runMigrations(pool, { schema });
    log.migrated = { current: migrated.current };

    // Data through the real repositories.
    const conn = (await pool.query(`insert into ${q(schema)}.connections (name, adapter_id, host, port, database_name, username) values ('rehearsal','postgres','db.example',5432,'app','reader') returning id`)).rows[0].id as string;
    const user = (await pool.query(`insert into ${q(schema)}.users (login, display_name) values ('rehearsal','Rehearsal') returning id`)).rows[0].id as string;
    const metadata = new PostgresMetadataRepository(pool, { schema });
    const overlays = new PostgresOverlayRepository(pool, { schema });
    const objects = Array.from({ length: 50 }, (_, i) => ({ id: `table:public.t${i}`, schemaId: "schema:public", name: `t${i}`, kind: "table" as const, searchText: `t${i}`, rowCount: i % 3 }));
    const columns = objects.map((o, i) => ({ id: `column:public.t${i}.id`, tableId: o.id, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" }));
    await metadata.saveCollection(conn, { id: "rehearsal:1", startedAt: new Date().toISOString() }, {
      catalog: { id: "catalog:app", name: "app" },
      server: { adapterId: "postgres", displayName: "PostgreSQL", version: "18" },
      schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
      objects, columns, primaryKeys: [], foreignKeys: [], indexes: [],
    });
    await overlays.putObjectOverlay(conn, "table:public.t1", { comment: "kept across restore", tags: ["rehearsal"] }, 1, { actor: { source: "user", userId: user } });
    await overlays.putColumnOverlay(conn, "column:public.t1.id", { note: "pk" }, null, { objectId: "table:public.t1" });
    await overlays.addRelation(conn, { relationType: "semantic", sourceTableId: "table:public.t1", targetTableId: "table:public.t2", label: "rehearsal link" });
    const diagrams = new PostgresDiagramRepository(pool, { schema });
    const diagram = await diagrams.createDiagram(conn, user, { name: "rehearsal", objectIds: ["table:public.t1"], visibility: "shared" });
    await diagrams.patchLayout(conn, diagram.id, user, { positions: { "table:public.t1": { x: 1, y: 2 } } });
    await new PostgresFavoriteRepository(pool, { schema }).addFavorite(conn, user, "table:public.t1");
    log.setupMs = Date.now() - t0;

    const beforeCounts = await counts(pool, schema);
    const beforeMigrations = (await pool.query(`select version, name, encode(checksum,'hex') as checksum from ${q(schema)}.schema_migrations order by version`)).rows;
    log.rowCountsBefore = beforeCounts;

    // 1) dump
    const t1 = Date.now();
    runPgTool(bin("pg_dump"), "pg_dump", pgDumpArgs(schema, dump), toolEnv, secrets);
    log.dump = { bytes: statSync(dump).size, ms: Date.now() - t1, tool: runPgTool(bin("pg_dump"), "pg_dump --version", ["--version"], toolEnv, secrets).trim() };

    // 2) move the original away, restore the dump under the original name
    await pool.query(`alter schema ${q(schema)} rename to ${q(source)}`);
    const t2 = Date.now();
    runPgTool(bin("pg_restore"), "pg_restore", pgRestoreArgs(dump, database), toolEnv, secrets);
    log.restoreMs = Date.now() - t2;

    // 3) verify
    const afterCounts = await counts(pool, schema);
    const afterMigrations = (await pool.query(`select version, name, encode(checksum,'hex') as checksum from ${q(schema)}.schema_migrations order by version`)).rows;
    const constraints = async (name: string) => Number((await pool.query(`select count(*)::int as n from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = $1`, [name])).rows[0].n);
    const indexes = async (name: string) => Number((await pool.query(`select count(*)::int as n from pg_indexes where schemaname = $1`, [name])).rows[0].n);
    const checks = {
      migrationsEqual: JSON.stringify(beforeMigrations) === JSON.stringify(afterMigrations),
      migrationVersions: afterMigrations.map((m: { version: number }) => m.version),
      rowCountsEqual: JSON.stringify(beforeCounts) === JSON.stringify(afterCounts),
      constraintsEqual: (await constraints(source)) === (await constraints(schema)),
      indexesEqual: (await indexes(source)) === (await indexes(schema)),
      historyImmutableAfterRestore: await pool.query(`update ${q(schema)}.overlay_history set version = version where true`).then(() => false, (e: { message?: string }) => /append-only/.test(e.message ?? "")),
    };

    // 4) health + read smoke against the restored schema
    const server = buildServer({
      healthCheck: { check: async () => { await pool.query("select 1"); return "connected" as never; } },
      schemaVersionCheck: createPostgresSchemaVersionCheck(pool, { schema }),
    });
    const health = await server.inject({ method: "GET", url: "/api/v1/health" });
    await server.close();
    const restoredOverlays = new PostgresOverlayRepository(pool, { schema });
    const restoredMetadata = new PostgresMetadataRepository(pool, { schema });
    const smoke = {
      healthStatus: health.statusCode,
      healthSchema: (health.json() as { schema?: unknown }).schema,
      latestCollectionObjects: (await restoredMetadata.forConnection(conn).listSchemaObjects()).data.length,
      overlayComment: (await restoredOverlays.getObjectOverlay(conn, "table:public.t1"))?.value.comment,
      historyEntries: (await restoredOverlays.listHistory(conn, { limit: 1000 })).length,
      diagramPositions: (await new PostgresDiagramRepository(pool, { schema }).getDiagram(conn, diagram.id, user))?.layout.positions,
      favorites: await new PostgresFavoriteRepository(pool, { schema }).listFavorites(conn, user),
    };
    console.log(JSON.stringify({ ...log, rowCountsAfter: afterCounts, checks, smoke }, null, 2));
    if (!checks.migrationsEqual || !checks.rowCountsEqual || !checks.constraintsEqual || !checks.indexesEqual || !checks.historyImmutableAfterRestore) {
      process.exitCode = 1;
    }
  } finally {
    await pool.query(`drop schema if exists ${q(schema)} cascade`).catch(() => undefined);
    await pool.query(`drop schema if exists ${q(source)} cascade`).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`rehearsal failed${typeof (error as { code?: unknown })?.code === "string" ? ` (${(error as { code: string }).code})` : ""}: ${error instanceof Error ? sanitizeErrorMessage(error.message.split("\n")[0] ?? "", secrets) : "unknown"}`);
  process.exit(1);
});
