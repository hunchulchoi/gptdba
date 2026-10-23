import type { Pool, PoolClient } from "pg";
import { ConflictError, GptdbaError, InvalidArgumentError, NotFoundError, QueryFailedError, UnauthenticatedError } from "@gptdba/core";
import { DEFAULT_APP_SCHEMA, assertSchemaName, quoteIdent } from "./migrate";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns `schema.table` qualifiers for an application schema (validated; never interpolates user input). */
export function tableQualifier(schema: string | undefined): (table: string) => string {
  const quoted = quoteIdent(assertSchemaName(schema ?? DEFAULT_APP_SCHEMA));
  return (table) => `${quoted}.${table}`;
}

/**
 * Turns a driver failure into a domain error without leaking driver text: a broken reference to the connection
 * is NotFound, a broken reference to a user is InvalidArgument, everything else is QueryFailed("app-store").
 */
export function mapPgError(error: unknown): GptdbaError {
  if (error instanceof GptdbaError) {
    return error;
  }
  const pg = error as { code?: string; constraint?: string };
  if (pg?.code === "23503") {
    if (/passkey_credential/.test(pg.constraint ?? "")) {
      return new UnauthenticatedError("Passkey login failed"); // a session for a passkey that no longer exists (GPTWEB-38)
    }
    return /actor_id|updated_by|created_by|owner_id|user_id|granted_by|requested_by/.test(pg.constraint ?? "") ? new InvalidArgumentError("Unknown user") : new NotFoundError("Connection");
  }
  if (pg?.code === "23505") {
    return new ConflictError("Resource already exists");
  }
  if (pg?.code === "22P02") {
    return new InvalidArgumentError("Malformed identifier");
  }
  return new QueryFailedError("app-store", error);
}

export function requireUuid(value: string, resource: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new NotFoundError(resource, value);
  }
}

/** Runs `fn` in one transaction on a pooled client; domain errors pass through, driver errors are mapped. */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new QueryFailedError("app-store", error);
  }
  let broken = false;
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      broken = true;
    }
    throw mapPgError(error);
  } finally {
    client.release(broken);
  }
}

/** Single statement outside an explicit transaction, with mapped errors. */
export async function runQuery<R extends object = Record<string, unknown>>(pool: Pool, text: string, values: unknown[]): Promise<{ rows: R[]; rowCount: number }> {
  try {
    const result = await pool.query(text, values);
    return { rows: result.rows as R[], rowCount: result.rowCount ?? 0 };
  } catch (error) {
    throw mapPgError(error);
  }
}

export const iso = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
