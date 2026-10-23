import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(__dirname, "../../..");
export const RUN_DIR = path.resolve(__dirname, "../.run");
export const STATE_FILE = path.join(RUN_DIR, "state.json");
// .env first: E2E_API_PORT / E2E_WEB_PORT may live there and the origin below is fixed at import time.
loadDotEnv();
export const API_PORT = Number(process.env.E2E_API_PORT ?? 18787);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 14173);
/** `localhost`, not 127.0.0.1: the API's CSRF check compares the Origin header with GPTDBA_ALLOWED_ORIGINS verbatim. */
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;

/**
 * Fills variables that are not set yet from the repo's `.env`, the way the documented workflow does it
 * (`set -a; . ./.env`): the file is sourced by a shell, so quoting inside values behaves identically. Never overrides.
 */
export function loadDotEnv(): void {
  const file = path.join(ROOT, ".env");
  if (!existsSync(file)) {
    return;
  }
  const result = spawnSync("bash", ["-c", 'set -a; . "$1" >/dev/null 2>&1; env -0', "bash", file], { encoding: "utf8", env: {} });
  if (result.status !== 0) {
    return;
  }
  const names = new Set(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name)),
  );
  for (const entry of result.stdout.split("\0")) {
    const eq = entry.indexOf("=");
    const name = entry.slice(0, eq);
    if (eq > 0 && names.has(name) && process.env[name] === undefined) {
      process.env[name] = entry.slice(eq + 1);
    }
  }
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required for the E2E suite (see docs/e2e.md)`);
  }
  return value;
}

export const hex = (bytes = 6): string => randomBytes(bytes).toString("hex");

export interface ProcId {
  pid: number;
  lstart: string;
  command: string;
}

/** Identity of a running process as `ps` reports it; undefined when it is gone. */
export function procIdOf(pid: number | undefined): ProcId | undefined {
  if (!pid) return undefined;
  const r = spawnSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8" });
  const line = r.stdout.trim();
  if (r.status !== 0 || !line) return undefined;
  // lstart is a fixed 24-character date ("Thu Oct 22 22:26:03 2026")
  return { pid, lstart: line.slice(0, 24), command: line.slice(24).trim() };
}

export interface E2eState {
  schema: string;
  mariaDatabase: string;
  apiPid?: number;
  webPid?: number;
  /** pid + start time + command line, to make sure a stale file never signals an unrelated process */
  apiProc?: ProcId;
  webProc?: ProcId;
  apiBase: string;
  webBase: string;
  users: Record<"admin" | "reader" | "editor" | "stranger", { id: string; login: string; password: string }>;
  connections: { pg: { id: string; name: string }; maria: { id: string; name: string } };
  /** Fixture source credentials, so specs can create connections through the UI and break/fix passwords. */
  maria: { host: string; port: number; username: string; password: string; database: string };
  pg: { host: string; port: number; username: string; password: string; database: string };
  /** GPTWEB-38: the second stack (passkeys required) while the 13-passkey spec runs; cleaned up like the main one. */
  passkey?: { schema: string; apiProc?: ProcId; webProc?: ProcId };
  /** GPTWEB-27: the second MariaDB database (`gptdba_test_e2e_<hex>_prod`) the 14-compare spec creates; dropped like the main one. */
  compare?: { database: string };
}

export function readState(): E2eState {
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as E2eState;
}
