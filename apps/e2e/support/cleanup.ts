import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client as PgClient } from "pg";
import { createConnection as createMariadbConnection } from "mariadb";
import { ProcId, RUN_DIR, STATE_FILE, hex, loadDotEnv, procIdOf } from "./env";

/** Parses postgres:// or mariadb:// URLs. Never log the result. */
export function parseUrl(url: string, defaultPort: number) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || defaultPort),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: parsed.searchParams.get("sslmode") === "require",
  };
}

async function stop(recorded: ProcId | undefined): Promise<void> {
  const pid = recorded?.pid;
  const now = procIdOf(pid);
  // Only signal the process we started: same pid, same start time, same command line. Anything else is a stale pid.
  if (!recorded || !pid || !now || now.lstart !== recorded.lstart || now.command !== recorded.command) {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
}

/** Drop with one retry on 57014 (query_canceled), the stray cancel the shared stage database occasionally emits. */
async function dropSchema(schema: string): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url || !/^gptdba_test_e2e_[0-9a-f]+$/.test(schema)) {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const client = new PgClient({ connectionString: url });
    try {
      await client.connect();
      await client.query(`drop schema if exists "${schema}" cascade`);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "57014" || attempt === 1) {
        throw error;
      }
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

async function dropMariaDatabases(database: string): Promise<void> {
  const url = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;
  if (!url || !/^gptdba_test_e2e_[0-9a-f]+$/.test(database)) {
    return;
  }
  const source = parseUrl(url, 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  try {
    for (const name of [database, `${database}_b`]) {
      await connection.query(`DROP DATABASE IF EXISTS \`${name}\``);
    }
  } finally {
    await connection.end();
  }
}

/** Drops the GPTWEB-27 comparison target database (and its `_b` sibling the fixture statements create). Name-guarded. */
async function dropCompareDatabase(database: string): Promise<void> {
  const url = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;
  if (!url || !/^gptdba_test_e2e_[0-9a-f]+_prod$/.test(database)) {
    return;
  }
  const source = parseUrl(url, 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  try {
    for (const name of [database, `${database}_b`]) {
      await connection.query(`DROP DATABASE IF EXISTS \`${name}\``);
    }
  } finally {
    await connection.end();
  }
}

/** Drops the 14-compare database recorded in state.json. Safe to run twice; keeps the entry on failure. */
export async function cleanupCompareDatabase(): Promise<void> {
  loadDotEnv();
  if (!existsSync(STATE_FILE)) {
    return;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { compare?: { database: string } };
  if (!state.compare) {
    return;
  }
  await dropCompareDatabase(state.compare.database);
  delete state.compare;
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/** Stops the GPTWEB-38 passkey stack (if any) and drops its schema. Safe to run twice; keeps the entry on failure. */
export async function cleanupPasskeyStack(): Promise<void> {
  loadDotEnv();
  if (!existsSync(STATE_FILE)) {
    return;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { passkey?: { schema: string; apiProc?: ProcId; webProc?: ProcId } };
  if (!state.passkey) {
    return;
  }
  await stop(state.passkey.webProc);
  await stop(state.passkey.apiProc);
  await dropSchema(state.passkey.schema);
  delete state.passkey;
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/** Stops the servers it started (by recorded PID only) and drops the throwaway schema and databases. Safe to run twice. */
export async function cleanupFromState(): Promise<void> {
  loadDotEnv();
  if (!existsSync(STATE_FILE)) {
    return;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { apiProc?: ProcId; webProc?: ProcId; schema?: string; mariaDatabase?: string };
  await stop(state.webProc);
  await stop(state.apiProc);
  const failures: unknown[] = [];
  await cleanupPasskeyStack().catch((e) => failures.push(e));
  await cleanupCompareDatabase().catch((e) => failures.push(e));
  if (state.schema) {
    await dropSchema(state.schema).catch((e) => failures.push(e));
  }
  if (state.mariaDatabase) {
    await dropMariaDatabases(state.mariaDatabase).catch((e) => failures.push(e));
  }
  if (failures.length === 0) {
    rmSync(STATE_FILE, { force: true });
    for (const file of readdirSync(RUN_DIR)) {
      if (/^storage-.*\.json$/.test(file)) {
        rmSync(path.join(RUN_DIR, file), { force: true }); // session cookies of this run
      }
    }
  } else {
    throw new Error(`E2E cleanup incomplete (state kept at ${STATE_FILE}): ${failures.map((f) => (f as Error).message).join("; ")}`);
  }
}

export { hex };
