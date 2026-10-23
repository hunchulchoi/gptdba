import { spawnSync } from "node:child_process";
import { sanitizeErrorMessage } from "@gptdba/core";

/**
 * Helpers for running pg_dump/pg_restore without ever putting the connection string on a command line.
 * Connection info travels in PG* environment variables; failures are reported as operation + exit code with
 * stderr sanitized, never as the spawn error (whose message contains the full command).
 */
export class PgToolError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "PgToolError";
  }
}

/** Environment for a libpq tool: PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE/PGSSLMODE/PGSSLROOTCERT from `url`; `DATABASE_URL` removed. */
export function pgToolEnv(url: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("invalid DATABASE_URL");
  }
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.DATABASE_URL;
  env.PGHOST = parsed.hostname;
  if (parsed.port) env.PGPORT = parsed.port;
  if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  env.PGDATABASE = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const ssl = parsed.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  const rootCert = parsed.searchParams.get("sslrootcert");
  if (rootCert) env.PGSSLROOTCERT = rootCert;
  return env;
}

export const pgDumpArgs = (schema: string, file: string): string[] => ["-Fc", "-n", schema, "--no-owner", "--no-privileges", "-f", file];
/** `database` is a name, not a secret; host/user/password come from the environment. */
export const pgRestoreArgs = (file: string, database: string): string[] => ["--exit-on-error", "--no-owner", "--no-privileges", "-d", database, file];

export function formatPgToolFailure(operation: string, exitCode: number | null, stderr: string, secrets: readonly string[]): string {
  const detail = sanitizeErrorMessage(stderr.trim().split("\n")[0] ?? "", secrets).slice(0, 300);
  return `${operation} failed (exit ${exitCode ?? "none"})${detail ? `: ${detail}` : ""}`;
}

/** Runs a tool synchronously. Throws PgToolError with a sanitized message; stdout is returned. */
export function runPgTool(binary: string, operation: string, args: string[], env: NodeJS.ProcessEnv, secrets: readonly string[]): string {
  const result = spawnSync(binary, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) {
    throw new PgToolError(`${operation} could not be started`, null);
  }
  if (result.status !== 0) {
    throw new PgToolError(formatPgToolFailure(operation, result.status, result.stderr ?? "", secrets), result.status);
  }
  return result.stdout ?? "";
}
