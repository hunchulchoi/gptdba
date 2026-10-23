import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupPasskeyStack } from "./cleanup";
import { API_PORT, ROOT, RUN_DIR, STATE_FILE, WEB_PORT, hex, loadDotEnv, procIdOf, requireEnv, type E2eState } from "./env";

/**
 * GPTWEB-38: a second, throwaway API + web stack with GPTDBA_REQUIRE_PASSKEY=true. The main stack (all other specs) keeps
 * the default (off). Own app schema `gptdba_test_e2e_<hex>` (so cleanupFromState's name guard covers it), ports one above
 * the main stack, RP ID `localhost`, allowed origin = the origin the second web is served from.
 */
export const PK_API_PORT = API_PORT + 1;
export const PK_WEB_PORT = WEB_PORT + 1;
export const PK_ORIGIN = `http://localhost:${PK_WEB_PORT}`;

export interface PasskeyStack {
  origin: string;
  users: { admin: { login: string; password: string }; member: { login: string; password: string } };
}

function patchState(patch: (state: E2eState) => void): void {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as E2eState;
  patch(state);
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function start(name: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const log = openSync(path.join(RUN_DIR, `${name}.log`), "w");
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", log, log] });
  closeSync(log);
  return child;
}

async function waitFor(url: string, label: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready (${last}); see ${RUN_DIR}/*.log`);
}

export async function startPasskeyStack(): Promise<PasskeyStack> {
  loadDotEnv();
  const schema = `gptdba_test_e2e_${hex(6)}`;
  const serverDir = path.join(ROOT, "apps/server");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DATABASE_URL: requireEnv("DATABASE_URL"),
    GPTDBA_SCHEMA: schema,
    GPTDBA_MASTER_KEY: process.env.E2E_MASTER_KEY ?? Buffer.from(hex(32), "hex").toString("base64"),
    GPTDBA_MASTER_KEY_ID: "e2e",
    PORT: String(PK_API_PORT),
    HOST: "127.0.0.1",
    GPTDBA_COOKIE_SECURE: "false",
    GPTDBA_ALLOWED_ORIGINS: PK_ORIGIN,
    GPTDBA_REQUIRE_PASSKEY: "true",
    GPTDBA_WEBAUTHN_RP_ID: "localhost",
    LOG_LEVEL: "warn",
    GPTDBA_EMBEDDING_PROVIDER: "fake",
    GPTDBA_EMBEDDING_DIMENSION: "1024",
  };
  // Recorded before anything exists so a crash still lets the next run's cleanup drop the schema.
  patchState((s) => {
    s.passkey = { schema };
  });
  try {
    const run = (args: string[], input?: string) => {
      const r = spawnSync("node", args, { cwd: serverDir, env, input, encoding: "utf8" });
      if (r.status !== 0) {
        throw new Error(`${path.basename(args[0]!)} failed (${r.status}): ${(r.stderr || r.stdout).replace(/postgres(ql)?:\/\/\S+/g, "postgres://***").slice(0, 400)}`);
      }
    };
    run(["dist/store/postgres/migrateCli.js"]);
    const users = {} as PasskeyStack["users"];
    for (const [key, system] of [["admin", true], ["member", false]] as const) {
      const login = `pk_${key}`;
      const password = `Pk-${hex(8)}-pw`;
      run(["dist/cli/userCreateCli.js", "--login", login, "--display-name", `PK ${key}`, ...(system ? ["--system-admin"] : [])], password + "\n");
      users[key] = { login, password };
    }
    // The check-secrets step must also look for these.
    const secretsFile = path.join(RUN_DIR, "secrets.json");
    const known = JSON.parse(readFileSync(secretsFile, "utf8")) as string[];
    writeFileSync(secretsFile, JSON.stringify([...known, users.admin.password, users.member.password]));

    const api = start("api-passkey", "node", ["dist/main.js"], serverDir, env);
    patchState((s) => {
      s.passkey = { schema, apiProc: procIdOf(api.pid) };
    });
    const web = start("web-passkey", path.join(ROOT, "node_modules/.bin/vite"), ["preview", "--host", "127.0.0.1", "--port", String(PK_WEB_PORT), "--strictPort"], path.join(ROOT, "apps/web"), {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GPTDBA_API_TARGET: `http://127.0.0.1:${PK_API_PORT}`,
    });
    patchState((s) => {
      s.passkey = { schema, apiProc: procIdOf(api.pid), webProc: procIdOf(web.pid) };
    });
    await waitFor(`http://127.0.0.1:${PK_API_PORT}/api/v1/health`, "passkey API");
    await waitFor(`http://127.0.0.1:${PK_WEB_PORT}/api/v1/health`, "passkey web -> API proxy");
    return { origin: PK_ORIGIN, users };
  } catch (error) {
    await cleanupPasskeyStack().catch(() => undefined);
    throw error;
  }
}

export { cleanupPasskeyStack as stopPasskeyStack };
