import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client, Pool, PoolClient } from "pg";

/** Forward-only SQL migration runner for the application schema (docs/decisions/gptweb-17-app-schema.md §4). */

export const DEFAULT_APP_SCHEMA = "gptdba";
const MIN_SERVER_VERSION_NUM = 140000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;

export interface Migration {
  version: number;
  name: string;
  /** sha256 of the file bytes; stored in schema_migrations and compared on every run. */
  checksum: Buffer;
  sql: string;
  /** `-- gptdba:no-transaction`: run outside a transaction under a session advisory lock (create index concurrently). */
  noTransaction: boolean;
  /** `-- gptdba:statement-timeout=600s`: overrides the default for this file (large backfills). */
  statementTimeoutMs?: number;
}

export interface ExtensionRequirement {
  name: string;
  /** Older versions fail the preflight. */
  minVersion?: string;
  /** Older versions only produce a warning. */
  recommendedVersion?: string;
}

export const REQUIRED_EXTENSIONS: ExtensionRequirement[] = [
  { name: "vector", minVersion: "0.5.0", recommendedVersion: "0.8.0" },
  { name: "pg_trgm" },
];

export interface MigrateOptions {
  /** Application schema; default `gptdba`. Must be a lowercase identifier. */
  schema?: string;
  migrationsDir?: string;
  /** Recorded in schema_migrations.app_version. */
  appVersion?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Defaults to vector >= 0.5 and pg_trgm. Tests inject fakes. */
  requiredExtensions?: ExtensionRequirement[];
}

export interface MigrationResult {
  schema: string;
  /** Versions applied by THIS call (a concurrent runner may have applied the others). */
  applied: number[];
  current: number;
  /** App schema, then the extension schemas. pg_catalog is searched implicitly before all of them. */
  searchPath: string[];
  warnings: string[];
}

/** The database is not ready for the app (missing extension, version, privilege). Messages never carry connection strings. */
export class MigrationPreflightError extends Error {
  readonly code = "MIGRATION_PREFLIGHT";
  constructor(
    message: string,
    readonly missingExtension?: string,
  ) {
    super(message);
    this.name = "MigrationPreflightError";
  }
}

/** Bad input or a state the operator must fix (schema name, file layout, database ahead of the build). Messages are safe to print. */
export class MigrationConfigError extends Error {
  readonly code = "MIGRATION_CONFIG";
  constructor(message: string) {
    super(message);
    this.name = "MigrationConfigError";
  }
}

/** An already applied migration file differs from what was applied. */
export class MigrationChecksumError extends Error {
  readonly code = "MIGRATION_CHECKSUM";
  constructor(readonly version: number) {
    super(`Migration ${String(version).padStart(4, "0")} was changed after it was applied (checksum mismatch). Add a new migration instead.`);
    this.name = "MigrationChecksumError";
  }
}

export function bundledMigrationsDir(): string {
  // Resolved relative to this file so it works from src (tests) and dist (the build copies the .sql files).
  return path.join(__dirname, "migrations");
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertSchemaName(name: string): string {
  if (!SCHEMA_NAME.test(name) || name.startsWith("pg_") || name === "public" || name === "information_schema") {
    throw new MigrationConfigError("Invalid schema name: use a lowercase identifier (a-z, 0-9, _), not public/pg_*");
  }
  return name;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

function parseDuration(text: string): number {
  const match = /^(\d+)(ms|s|min)$/.exec(text);
  if (!match) {
    throw new MigrationConfigError(`Invalid statement-timeout directive: ${text}`);
  }
  return Number(match[1]) * ({ ms: 1, s: 1000, min: 60_000 } as const)[match[2] as "ms" | "s" | "min"];
}

export function loadMigrations(dir: string = bundledMigrationsDir()): Migration[] {
  const files = readdirSync(dir).filter((file) => file.endsWith(".sql"));
  const parsed = files.map((file) => {
    const match = FILE_NAME.exec(file);
    if (!match) {
      throw new MigrationConfigError(`Migration file name must look like 0001_name.sql: ${file}`);
    }
    const bytes = readFileSync(path.join(dir, file));
    const sql = bytes.toString("utf8");
    const header: string[] = [];
    for (const line of sql.split("\n")) {
      if (!line.startsWith("--")) {
        break;
      }
      header.push(line.trim());
    }
    const timeout = header.map((line) => /^--\s*gptdba:statement-timeout=(\S+)$/.exec(line)?.[1]).find((value) => value !== undefined);
    const migration: Migration = {
      version: Number(match[1]),
      name: match[2],
      checksum: createHash("sha256").update(bytes).digest(),
      sql,
      noTransaction: header.some((line) => /^--\s*gptdba:no-transaction$/.test(line)),
      ...(timeout === undefined ? {} : { statementTimeoutMs: parseDuration(timeout) }),
    };
    return migration;
  });
  parsed.sort((a, b) => a.version - b.version);
  parsed.forEach((migration, index) => {
    if (index > 0 && parsed[index - 1].version === migration.version) {
      throw new MigrationConfigError(`Duplicate migration version ${String(migration.version).padStart(4, "0")}`);
    }
    if (migration.version !== index + 1) {
      throw new MigrationConfigError(`Missing migration ${String(index + 1).padStart(4, "0")}: versions must be contiguous from 0001`);
    }
  });
  return parsed;
}

export function expectedSchemaVersion(dir: string = bundledMigrationsDir()): number {
  return loadMigrations(dir).length;
}

/** The newest applied version, `null` when the schema or its schema_migrations table does not exist yet. */
export async function readSchemaVersion(pool: Pool, schema: string = DEFAULT_APP_SCHEMA): Promise<number | null> {
  const table = `${quoteIdent(assertSchemaName(schema))}.schema_migrations`;
  const exists = await pool.query("select to_regclass($1) is not null as present", [table]);
  if (!exists.rows[0].present) {
    return null;
  }
  const result = await pool.query(`select coalesce(max(version), 0)::int as current from ${table}`);
  return result.rows[0].current as number;
}

interface PreflightResult {
  searchPath: string[];
  warnings: string[];
}

async function preflight(client: Pick<PoolClient, "query">, schema: string, required: ExtensionRequirement[]): Promise<PreflightResult> {
  const info = await client.query(
    "select current_setting('server_version_num')::int as num, current_setting('server_version') as text, current_database() as db",
  );
  const { num, text, db } = info.rows[0] as { num: number; text: string; db: string };
  if (num < MIN_SERVER_VERSION_NUM) {
    throw new MigrationPreflightError(`PostgreSQL 14 이상이 필요합니다 (현재 ${text}).`);
  }

  const names = required.map((extension) => extension.name);
  const found = await client.query(
    `select e.extname, e.extversion, n.nspname, has_schema_privilege(n.oid, 'USAGE') as can_use,
            has_schema_privilege(n.oid, 'CREATE') as can_create,
            exists (select 1 from aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
                     where a.grantee = 0 and a.privilege_type = 'CREATE') as public_create
       from pg_extension e join pg_namespace n on n.oid = e.extnamespace
      where e.extname = any($1::text[])`,
    [names],
  );
  const byName = new Map(found.rows.map((row) => [row.extname as string, row]));
  const warnings: string[] = [];
  // pg_catalog is deliberately NOT listed: when absent PostgreSQL searches it implicitly FIRST (built-ins can never be
  // shadowed), and unqualified CREATE still lands in the app schema. Listing it first would make CREATE target pg_catalog.
  const searchPath = [schema];
  for (const extension of required) {
    const row = byName.get(extension.name);
    if (!row) {
      throw new MigrationPreflightError(
        `확장 '${extension.name}'가 데이터베이스 "${db}"에 없습니다. 앱 계정은 확장을 만들 수 없습니다. ` +
          `DB 관리자가 해당 데이터베이스에서 CREATE EXTENSION ${extension.name}; 를 실행한 뒤 다시 시도하세요.`,
        extension.name,
      );
    }
    if (extension.minVersion && compareVersions(row.extversion, extension.minVersion) < 0) {
      throw new MigrationPreflightError(
        `확장 '${extension.name}' ${row.extversion}은(는) 너무 오래되었습니다. ${extension.minVersion} 이상이 필요합니다. ` +
          `DB 관리자가 ALTER EXTENSION ${extension.name} UPDATE; 를 실행하세요.`,
        extension.name,
      );
    }
    if (extension.recommendedVersion && compareVersions(row.extversion, extension.recommendedVersion) < 0) {
      warnings.push(`확장 '${extension.name}' ${row.extversion}: ${extension.recommendedVersion} 이상을 권장합니다.`);
    }
    if (!row.can_use) {
      throw new MigrationPreflightError(`확장 '${extension.name}'의 스키마 "${row.nspname}"에 대한 USAGE 권한이 없습니다.`, extension.name);
    }
    if (row.nspname !== schema && (row.public_create || row.can_create)) {
      warnings.push(
        `확장 스키마 "${row.nspname}"에 ${row.public_create ? "PUBLIC이" : "앱 계정이"} CREATE 권한을 가지고 있습니다. ` +
          `확장 연산자/함수 이름을 가로채는 객체가 만들어질 수 있으니 REVOKE CREATE ON SCHEMA ${row.nspname} FROM PUBLIC; 을 권장합니다.`,
      );
    }
    if (!searchPath.includes(row.nspname)) {
      searchPath.push(row.nspname);
    }
  }

  const existing = await client.query(
    "select pg_has_role(current_user, nspowner, 'MEMBER') as owned from pg_namespace where nspname = $1",
    [schema],
  );
  if (existing.rowCount === 0) {
    const canCreate = await client.query("select has_database_privilege(current_user, current_database(), 'CREATE') as ok");
    if (!canCreate.rows[0].ok) {
      throw new MigrationPreflightError(`스키마 "${schema}"를 만들 CREATE 권한이 데이터베이스 "${db}"에 없습니다. DB 관리자가 스키마를 만들어 앱 계정에 소유권을 주세요.`);
    }
  } else if (!existing.rows[0].owned) {
    throw new MigrationPreflightError(`스키마 "${schema}"의 소유자가 앱 계정이 아닙니다. 소유권을 부여한 뒤 다시 시도하세요.`);
  }
  return { searchPath, warnings: [...new Set(warnings)] };
}

function intMs(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new MigrationConfigError("timeouts must be non-negative integers (ms)");
  }
  return value;
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Applies pending migrations in order. Preflight first (never creates extensions), then one transaction per file
 * under an advisory lock (concurrent runners serialize and skip what the winner applied). A changed applied file or a
 * database that is ahead of the code is refused before anything is applied.
 */
export async function runMigrations(pool: Pool, options: MigrateOptions = {}): Promise<MigrationResult> {
  const schema = assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA);
  const migrations = loadMigrations(options.migrationsDir);
  const lockTimeout = intMs(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const defaultStatementTimeout = intMs(options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS);
  const lockKey = `gptdba:migration:${schema}`;
  const qSchema = quoteIdent(schema);
  const table = `${qSchema}.schema_migrations`;

  const probe = await pool.connect();
  let pre: PreflightResult;
  try {
    pre = await preflight(probe, schema, options.requiredExtensions ?? REQUIRED_EXTENSIONS);
  } finally {
    probe.release();
  }
  const searchPath = pre.searchPath.map(quoteIdent).join(", ");

  const limits = async (client: PoolClient, statementTimeoutMs: number, local: boolean): Promise<void> => {
    const scope = local ? "set local" : "set";
    await client.query(`${scope} lock_timeout = '${lockTimeout}ms'`);
    await client.query(`${scope} statement_timeout = '${statementTimeoutMs}ms'`);
  };

  // Bootstrap: schema + bookkeeping table, serialized so concurrent first runs do not race on `create schema`.
  await inTransaction(pool, async (client) => {
    await limits(client, defaultStatementTimeout, true);
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [lockKey]);
    await client.query(`create schema if not exists ${qSchema}`);
    await client.query(
      `create table if not exists ${table} (
         version     int primary key,
         name        text not null,
         checksum    bytea not null,
         applied_at  timestamptz not null default now(),
         duration_ms int not null,
         app_version text
       )`,
    );
  });

  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  const appliedRows = await pool.query(`select version, checksum from ${table} order by version`);
  for (const row of appliedRows.rows as Array<{ version: number; checksum: Buffer }>) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new MigrationConfigError(
        `The database is ahead of this build: migration ${String(row.version).padStart(4, "0")} is applied but unknown. Deploy a newer build.`,
      );
    }
    if (!file.checksum.equals(row.checksum)) {
      throw new MigrationChecksumError(row.version);
    }
  }

  const applied: number[] = [];
  for (const migration of migrations) {
    const statementTimeout = migration.statementTimeoutMs ?? defaultStatementTimeout;
    const record = async (client: PoolClient, startedAt: number): Promise<void> => {
      await client.query(
        `insert into ${table} (version, name, checksum, duration_ms, app_version) values ($1, $2, $3, $4, $5)`,
        [migration.version, migration.name, migration.checksum, Math.round(Date.now() - startedAt), options.appVersion ?? null],
      );
    };
    // Re-checked under the lock: a concurrent runner may have applied this file while we waited.
    const alreadyApplied = async (client: PoolClient): Promise<boolean> => {
      const row = await client.query(`select checksum from ${table} where version = $1`, [migration.version]);
      if (row.rowCount === 0) {
        return false;
      }
      if (!migration.checksum.equals(row.rows[0].checksum)) {
        throw new MigrationChecksumError(migration.version);
      }
      return true;
    };

    if (!migration.noTransaction) {
      const didApply = await inTransaction(pool, async (client) => {
        await limits(client, statementTimeout, true);
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [lockKey]);
        if (await alreadyApplied(client)) {
          return false;
        }
        const startedAt = Date.now();
        await client.query(`set local search_path = ${searchPath}`);
        await client.query(migration.sql);
        await record(client, startedAt);
        return true;
      });
      if (didApply) {
        applied.push(migration.version);
      }
      continue;
    }

    // No-transaction file: session-level lock on a dedicated connection. The file must be one idempotent statement.
    const client = await pool.connect();
    let locked = false;
    let broken = false;
    try {
      await limits(client, statementTimeout, false);
      await client.query("select pg_advisory_lock(hashtext($1))", [lockKey]);
      locked = true;
      if (!(await alreadyApplied(client))) {
        const startedAt = Date.now();
        await client.query(`set search_path = ${searchPath}`);
        await client.query(migration.sql);
        await record(client, startedAt);
        applied.push(migration.version);
      }
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      try {
        if (locked && !broken) {
          await client.query("select pg_advisory_unlock(hashtext($1))", [lockKey]);
        }
        await client.query("reset all");
      } catch {
        broken = true;
      }
      // A connection that may still hold the session lock or custom settings is destroyed, not pooled.
      client.release(broken);
    }
  }

  return { schema, applied, current: migrations.length, searchPath: pre.searchPath, warnings: pre.warnings };
}

/**
 * A pool whose sessions use the same search_path the migrations ran with (app schema, extension schemas; pg_catalog is
 * implicitly searched first), so `<=>`/`gin_trgm_ops` resolve and built-ins cannot be shadowed. Runs the preflight once at creation.
 */
export async function createApplicationPool(
  url: string,
  options: { schema?: string; max?: number; requiredExtensions?: ExtensionRequirement[] } = {},
): Promise<Pool> {
  const schema = assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA);
  const probe = new Client({ connectionString: url });
  await probe.connect();
  let searchPath: string[];
  try {
    searchPath = (await preflight(probe, schema, options.requiredExtensions ?? REQUIRED_EXTENSIONS)).searchPath;
  } finally {
    await probe.end();
  }
  if (!searchPath.every((name) => /^[a-z_][a-z0-9_]*$/.test(name))) {
    throw new MigrationConfigError("Schema names that need quoting are not supported for the runtime search_path");
  }
  return new Pool({ connectionString: url, max: options.max ?? 10, options: `-c search_path=${searchPath.join(",")}` });
}
