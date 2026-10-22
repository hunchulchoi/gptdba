import type { Pool, PoolClient } from "pg";
import type { SchemaVersionCheck } from "../../schemaVersionCheck";
import { DEFAULT_APP_SCHEMA, assertSchemaName, expectedSchemaVersion, quoteIdent } from "./migrate";

const DEFAULT_DEADLINE_MS = 3000;

function timeoutError(): Error {
  return Object.assign(new Error("schema version check deadline exceeded"), { code: "TIMEOUT" });
}

/**
 * Reads the applied schema version. One overall deadline covers connection acquisition and the query; a connection
 * that was still busy when it expired is destroyed instead of being returned to the pool.
 */
export function createPostgresSchemaVersionCheck(
  pool: Pool,
  options: { schema?: string; expected?: number; deadlineMs?: number } = {},
): SchemaVersionCheck {
  const schema = assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA);
  const expected = options.expected ?? expectedSchemaVersion();
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const table = `${quoteIdent(schema)}.schema_migrations`;

  return {
    expected,
    async check() {
      let timedOut = false;
      let client: PoolClient | undefined;
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(timeoutError());
        }, deadlineMs);
      });
      const work = (async () => {
        const acquired = await pool.connect();
        if (timedOut) {
          acquired.release(true); // arrived after we gave up
          throw timeoutError();
        }
        client = acquired;
        await client.query(`set statement_timeout = ${Math.max(1, Math.trunc(deadlineMs))}`);
        const exists = await client.query("select to_regclass($1) is not null as present", [table]);
        if (!exists.rows[0].present) {
          return null;
        }
        const result = await client.query(`select coalesce(max(version), 0)::int as current from ${table}`);
        return result.rows[0].current as number;
      })();
      work.catch(() => undefined);
      let released = false;
      try {
        const current = await Promise.race([work, deadline]);
        await client?.query("reset statement_timeout");
        client?.release();
        released = true;
        return { expected, current, ok: current !== null && current >= expected };
      } catch (error) {
        if (client && !released) {
          client.release(true); // busy, stalled or timed out: never pool it again
          released = true;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
