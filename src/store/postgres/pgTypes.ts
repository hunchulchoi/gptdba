/** Minimal structural subset of `pg.Pool` / `pg.PoolClient` so stores stay testable without a driver. */
export interface PgQueryResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rows: any[];
  rowCount?: number | null;
}

export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
}

export interface PgClientLike extends PgQueryable {
  release(error?: Error | boolean): void;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgClientLike>;
  end?(): Promise<void>;
}

export const DEFAULT_METADATA_SCHEMA = "gptdba";

const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Validates and double-quotes a schema name for interpolation into DDL. Profile ids never go through here. */
export function quoteSchemaName(schemaName: string): string {
  if (!SAFE_IDENTIFIER.test(schemaName)) {
    throw new Error(`Invalid schema name "${schemaName}": use letters, digits and underscores (max 63, not starting with a digit).`);
  }

  return `"${schemaName}"`;
}

export async function withTransaction<T>(pool: PgPoolLike, work: (client: PgClientLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // The original error is more useful than a failed rollback.
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Turns a driver/connection error into text safe to show users: keeps the error code and
 * message but strips the connection string and its user/password.
 */
export function describePostgresError(error: unknown, connectionString?: string): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
  let message = error instanceof Error ? error.message : String(error);

  const secrets: string[] = [];
  if (connectionString) {
    secrets.push(connectionString);
    try {
      const url = new URL(connectionString);
      secrets.push(decodeURIComponent(url.password), decodeURIComponent(url.username), url.password, url.username);
    } catch {
      // Not a URL (e.g. key=value form); still redact password=... below.
    }
  }

  for (const secret of secrets.filter((value) => value.length > 0).sort((a, b) => b.length - a.length)) {
    message = message.split(secret).join("***");
  }
  message = message.replace(/(postgres(?:ql)?:\/\/)[^@\s]*@/gi, "$1***@").replace(/(password\s*=\s*)\S+/gi, "$1***");

  return code ? `[${code}] ${message}` : message;
}
