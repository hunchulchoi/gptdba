import type { Pool, PoolClient } from "pg";
import type { CollectorLock } from "../../jobs/collector";
import { DEFAULT_APP_SCHEMA, assertSchemaName } from "./migrate";

/** Namespace of the lock (first key); the second key is derived from the application schema name. */
const LOCK_NAMESPACE = 0x67707431; // "gpt1"

export interface PostgresCollectorLockOptions {
  schema?: string;
  /** How often the held connection is probed (default 10s). A failed probe means the lease is lost. */
  heartbeatMs?: number;
}

/**
 * Session-level `pg_try_advisory_lock` on a dedicated connection held for the process lifetime (it is taken out
 * of the pool). If the process or connection dies the server frees the lock, so a standby can take over.
 * One lock per application schema, so test schemas and real deployments never collide.
 */
export class PostgresCollectorLock implements CollectorLock {
  private client?: PoolClient;
  private heartbeat?: NodeJS.Timeout;
  private listener?: () => void;
  private readonly schema: string;
  private readonly heartbeatMs: number;

  constructor(
    private readonly pool: Pool,
    options: PostgresCollectorLockOptions = {},
  ) {
    this.schema = assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA);
    this.heartbeatMs = options.heartbeatMs ?? 10_000;
  }

  onLost(listener: () => void): void {
    this.listener = listener;
  }

  async tryAcquire(): Promise<boolean> {
    if (this.client) {
      return true;
    }
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1, hashtext($2)) as ok", [LOCK_NAMESPACE, this.schema]);
      if (!result.rows[0]?.ok) {
        client.release();
        return false;
      }
    } catch (error) {
      client.release(true);
      throw error;
    }
    this.client = client;
    client.on("error", () => this.lose(client));
    this.heartbeat = setInterval(() => {
      client.query("select 1").catch(() => this.lose(client));
    }, this.heartbeatMs);
    this.heartbeat.unref();
    return true;
  }

  async release(): Promise<void> {
    const client = this.client;
    this.forget();
    if (client) {
      await client.query("select pg_advisory_unlock($1, hashtext($2))", [LOCK_NAMESPACE, this.schema]).catch(() => undefined);
      client.release(true); // destroy the session: the lock cannot outlive it
    }
  }

  private lose(client: PoolClient): void {
    if (this.client !== client) {
      return;
    }
    this.forget();
    client.release(true);
    this.listener?.();
  }

  private forget(): void {
    this.client = undefined;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }
}
