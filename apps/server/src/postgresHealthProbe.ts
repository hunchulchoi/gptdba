import { Client } from "pg";
import type { HealthProbe } from "./healthProbe";

const EXTENSIONS = ["vector", "pg_trgm"];

/** Subset of pg.Client used by the probe (injectable for tests). */
export interface ProbeClient {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<{ extname: string; extversion: string }> }>;
  end(): Promise<unknown>;
  /** Forcibly closes the socket without waiting for the server. */
  destroy(): void;
  on?(event: "error", listener: () => void): unknown;
}

export interface PostgresProbeOptions {
  connectTimeoutMs?: number;
  /** Overall deadline for connect + query. */
  deadlineMs?: number;
  clientFactory?: (connectionString: string, options: { connectTimeoutMs: number; deadlineMs: number }) => ProbeClient;
}

function defaultClientFactory(connectionString: string, o: { connectTimeoutMs: number; deadlineMs: number }): ProbeClient {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: o.connectTimeoutMs,
    query_timeout: o.deadlineMs,
    statement_timeout: o.deadlineMs,
  });
  return {
    connect: () => client.connect(),
    query: (text, values) => client.query(text, values) as never,
    end: () => client.end(),
    destroy: () => {
      (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
    },
    on: (event, listener) => client.on(event, listener),
  };
}

function timeoutError(): Error {
  return Object.assign(new Error("health probe deadline exceeded"), { code: "TIMEOUT" });
}

export function createPostgresHealthProbe(connectionString: string, options: PostgresProbeOptions = {}): HealthProbe {
  const connectTimeoutMs = options.connectTimeoutMs ?? 3000;
  const deadlineMs = options.deadlineMs ?? 5000;
  const factory = options.clientFactory ?? defaultClientFactory;

  return {
    async check() {
      const client = factory(connectionString, { connectTimeoutMs, deadlineMs });
      // Prevent an unhandled 'error' event from crashing the process after connect.
      client.on?.("error", () => undefined);
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError()), deadlineMs);
      });
      const work = (async () => {
        await client.connect();
        const result = await client.query("select extname, extversion from pg_extension where extname = any($1::text[])", [
          EXTENSIONS,
        ]);
        const extensions: Record<string, string> = {};
        for (const row of result.rows) {
          extensions[row.extname] = row.extversion;
        }
        return { connected: true as const, extensions };
      })();
      work.catch(() => undefined); // avoid unhandled rejection if the deadline wins
      try {
        return await Promise.race([work, deadline]);
      } finally {
        clearTimeout(timer);
        await cleanup(client);
      }
    },
  };
}

/** Closes gracefully but never waits more than a moment; falls back to destroying the socket. */
async function cleanup(client: ProbeClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const graceful = client.end().then(
    () => true,
    () => true,
  );
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), 500);
  });
  const ok = await Promise.race([graceful, expired]);
  clearTimeout(timer);
  if (!ok) {
    client.destroy();
  }
}
