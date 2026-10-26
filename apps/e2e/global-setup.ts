import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { request } from "@playwright/test";
import { createConnection as createMariadbConnection } from "mariadb";
import { acceptanceStatements } from "../../packages/adapters/test/fixtures/acceptance/load";
import { cleanupFromState, parseUrl } from "./support/cleanup";
import { API_PORT, E2eState, ROOT, RUN_DIR, STATE_FILE, WEB_ORIGIN, WEB_PORT, hex, loadDotEnv, procIdOf, requireEnv } from "./support/env";

type Partial2 = Partial<E2eState> & { schema: string; mariaDatabase: string };

const FAKE_CONCEPTS = JSON.stringify({
  구매자: "customers",
  고객: "customers",
  고객별: "customers",
  주문: "orders",
  주문서: "orders",
  주문헤더: "orders",
  감사: "audit",
  로그: "log",
});

/** Values the post-run check (scripts/check-secrets.mjs) must not find in any retained artifact. */
function writeSecrets(users: E2eState["users"]): void {
  const values = Object.values(users).map((u) => u.password);
  writeFileSync(path.join(RUN_DIR, "secrets.json"), JSON.stringify(values));
}

function save(state: Partial2): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; input?: string }): string {
  const result = spawnSync(command, args, { cwd: options.cwd, env: options.env, input: options.input, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${path.basename(args[0] ?? command)} failed (${result.status}): ${(result.stderr || result.stdout).replace(/postgres(ql)?:\/\/\S+/g, "postgres://***").slice(0, 400)}`);
  }
  return result.stdout;
}

function startProcess(name: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const log = openSync(path.join(RUN_DIR, `${name}.log`), "w");
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", log, log] });
  closeSync(log);
  child.on("exit", (code) => {
    if (code !== null && code !== 0 && code !== 143) {
      console.error(`[e2e] ${name} exited with ${code}; see ${path.join(RUN_DIR, `${name}.log`)}`);
    }
  });
  return child;
}

async function waitFor(url: string, label: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready (${last}); see ${RUN_DIR}/*.log`);
}

async function provisionMaria(database: string): Promise<E2eState["maria"]> {
  const source = parseUrl(requireEnv("GPTDBA_TEST_MARIADB_ADMIN_URL"), 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  try {
    for (const statement of acceptanceStatements("mariadb", database)) {
      await connection.query(statement);
    }
    // The shared fixture is a customers <- Orders <- OrderItems chain plus FK-less tables. The browser suite also needs a
    // second, unrelated group (so "disconnected nodes" are real) and a view over it.
    for (const statement of [
      `CREATE TABLE \`${database}\`.\`warehouses\` (id INT PRIMARY KEY, label VARCHAR(100)) ENGINE=InnoDB COMMENT='창고'`,
      `CREATE TABLE \`${database}\`.\`stock_levels\` (warehouse_id INT NOT NULL, sku VARCHAR(40) NOT NULL, qty INT, PRIMARY KEY (warehouse_id, sku), CONSTRAINT stock_wh_fk FOREIGN KEY (warehouse_id) REFERENCES \`${database}\`.\`warehouses\` (id)) ENGINE=InnoDB`,
    ]) {
      await connection.query(statement);
    }
  } finally {
    await connection.end();
  }
  return { host: source.host, port: source.port, username: source.username, password: source.password, database };
}

export default async function globalSetup(): Promise<void> {
  loadDotEnv();
  mkdirSync(RUN_DIR, { recursive: true });
  // A previous run that died before its teardown left a state file: clean that up first.
  await cleanupFromState();
  const databaseUrl = requireEnv("DATABASE_URL");
  requireEnv("GPTDBA_TEST_MARIADB_ADMIN_URL");
  const pgSource = parseUrl(requireEnv("GPTDBA_TEST_POSTGRE_URL"), 5432);

  const suffix = hex(6);
  const state: Partial2 = { schema: `gptdba_test_e2e_${suffix}`, mariaDatabase: `gptdba_test_e2e_${suffix}` };
  save(state);
  try {
    await setup(state, databaseUrl, pgSource);
  } catch (error) {
    await cleanupFromState().catch((cleanupError) => console.error(String(cleanupError)));
    throw error;
  }
}

async function setup(state: Partial2, databaseUrl: string, pgSource: ReturnType<typeof parseUrl>): Promise<void> {
  const apiBase = `http://127.0.0.1:${API_PORT}`;
  const webBase = WEB_ORIGIN;
  state.apiBase = apiBase;
  state.webBase = webBase;

  // Secrets: the master key is per run (the connections it protects are per run too).
  const masterKey = process.env.E2E_MASTER_KEY ?? randomBytes(32).toString("base64");
  const serverEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DATABASE_URL: databaseUrl,
    GPTDBA_SCHEMA: state.schema,
    GPTDBA_MASTER_KEY: masterKey,
    GPTDBA_MASTER_KEY_ID: "e2e",
    PORT: String(API_PORT),
    HOST: "127.0.0.1",
    GPTDBA_COOKIE_SECURE: "false",
    GPTDBA_ALLOWED_ORIGINS: WEB_ORIGIN,
    LOG_LEVEL: "warn",
    // Test-only fake embeddings: deterministic, no network (GPTWEB-12). NOTE: no OPENAI_API_KEY is passed on purpose.
    GPTDBA_EMBEDDING_PROVIDER: "fake",
    GPTDBA_EMBEDDING_DIMENSION: "1024",
    GPTDBA_FAKE_EMBEDDING_CONCEPTS: FAKE_CONCEPTS,
    GPTDBA_EMBEDDING_SWEEP_MS: "3000",
    // Test-only fake AI classifier (GPTWEB-33): deterministic keyword rules, no network, no OPENAI_API_KEY needed.
    GPTDBA_CLASSIFICATION_PROVIDER: "fake",
    GPTDBA_CLASSIFICATION_SWEEP_MS: "3000",
    GPTDBA_SEARCH_REFRESH_WAIT_MS: "3000",
    GPTDBA_COLLECT_TIMEOUT_MS: "120000",
    GPTDBA_TEST_CONNECTION_TIMEOUT_MS: "15000",
  };
  const serverDir = path.join(ROOT, "apps/server");

  // 1. App schema + users, through the repo's own CLIs (build output: `npm run test:e2e` builds first).
  console.log(`[e2e] migrating ${state.schema}`);
  run("node", ["dist/store/postgres/migrateCli.js"], { cwd: serverDir, env: serverEnv });
  const users = {} as E2eState["users"];
  for (const [key, system] of [["admin", true], ["reader", false], ["editor", false], ["stranger", false]] as const) {
    const login = `e2e_${key}`;
    const password = `E2e-${hex(8)}-pw`;
    run("node", ["dist/cli/userCreateCli.js", "--login", login, "--display-name", `E2E ${key}`, ...(system ? ["--system-admin"] : [])], { cwd: serverDir, env: serverEnv, input: `${password}\n` });
    users[key] = { id: "", login, password };
  }
  state.users = users;
  save(state);
  writeSecrets(users);

  // 2. Source fixture databases.
  state.maria = await provisionMaria(state.mariaDatabase);
  state.pg = { host: pgSource.host, port: pgSource.port, username: pgSource.username, password: pgSource.password, database: pgSource.database };
  save(state);

  // 3. API + web.
  console.log("[e2e] starting API and web");
  const api = startProcess("api", "node", ["dist/main.js"], serverDir, serverEnv);
  state.apiPid = api.pid;
  state.apiProc = procIdOf(api.pid);
  save(state);
  const webDir = path.join(ROOT, "apps/web");
  const web = startProcess("web", path.join(ROOT, "node_modules/.bin/vite"), ["preview", "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort"], webDir, {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GPTDBA_API_TARGET: apiBase,
  });
  state.webPid = web.pid;
  state.webProc = procIdOf(web.pid);
  save(state);
  await waitFor(`${apiBase}/api/v1/health`, "API");
  await waitFor(`http://127.0.0.1:${WEB_PORT}/`, "web");
  await waitFor(`http://127.0.0.1:${WEB_PORT}/api/v1/health`, "web -> API proxy");

  // 4. Sessions (storage states), grants and connections through the public API, exactly as the browser would.
  const sessions: Record<string, string> = {};
  for (const key of Object.keys(users) as (keyof E2eState["users"])[]) {
    const ctx = await request.newContext({ baseURL: webBase, extraHTTPHeaders: { Origin: WEB_ORIGIN } });
    const res = await ctx.post("/api/v1/auth/login", { data: { login: users[key].login, password: users[key].password } });
    if (!res.ok()) {
      throw new Error(`login of ${key} failed: ${res.status()}`);
    }
    users[key].id = ((await res.json()) as { user: { id: string } }).user.id;
    const file = path.join(RUN_DIR, `storage-${key}.json`);
    await ctx.storageState({ path: file });
    sessions[key] = file;
    await ctx.dispose();
  }
  save(state);

  const admin = await request.newContext({ baseURL: webBase, extraHTTPHeaders: { Origin: WEB_ORIGIN }, storageState: sessions.admin! });
  const create = async (name: string, adapterId: string, source: { host: string; port: number; username: string; password: string; database: string }) => {
    const res = await admin.post("/api/v1/connections", { data: { name, adapterId, host: source.host, port: source.port, databaseName: source.database, username: source.username, password: source.password } });
    if (res.status() !== 201) {
      throw new Error(`creating connection ${name} failed: ${res.status()}`);
    }
    return { id: ((await res.json()) as { id: string }).id, name };
  };
  const pg = await create("pos_scm", "postgres", state.pg);
  const maria = await create("e2e_maria", "mariadb", state.maria);
  state.connections = { pg, maria };
  save(state);
  for (const conn of [pg, maria]) {
    const grants = [
      { userId: users.reader.id, level: "read" },
      { userId: users.editor.id, level: "edit" },
    ];
    const res = await admin.put(`/api/v1/connections/${conn.id}/permissions`, { data: { grants } });
    if (!res.ok()) {
      throw new Error(`granting on ${conn.name} failed: ${res.status()}`);
    }
  }
  // 5. First collections via the API so most specs start from browsable data (the UI collection flow has its own spec).
  // The collector reads every database the MariaDB account can see (other throwaway test databases included): keep only the fixture.
  const only = Array.from(state.mariaDatabase, (char, i) => `^${state.mariaDatabase!.slice(0, i)}[^${char}]`);
  const exclusions = await admin.put(`/api/v1/connections/${maria.id}/exclusions`, { data: { tableIds: [], patterns: [...only, `^${state.mariaDatabase}_b`] } });
  if (!exclusions.ok()) {
    throw new Error(`setting exclusions failed: ${exclusions.status()}`);
  }
  for (const conn of [pg, maria]) {
    const started = await admin.post(`/api/v1/connections/${conn.id}/collections`);
    if (started.status() !== 202) {
      throw new Error(`starting collection of ${conn.name} failed: ${started.status()}`);
    }
    const colId = ((await started.json()) as { collectionId: string }).collectionId;
    const deadline = Date.now() + 120_000;
    for (;;) {
      const detail = (await (await admin.get(`/api/v1/connections/${conn.id}/collections/${colId}`)).json()) as { status: string; errorCode?: string };
      if (detail.status === "succeeded") {
        break;
      }
      if (detail.status === "failed" || Date.now() > deadline) {
        throw new Error(`collection of ${conn.name} ${detail.status} ${detail.errorCode ?? ""}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  await admin.dispose();
  console.log("[e2e] ready");
}
