import { describe, expect, it, vi } from "vitest";
import { createProfileMetadataStores } from "../src/store/createProfileMetadataStores";
import { migratePostgresMetadataSchema } from "../src/store/postgres/migrations";
import { describePostgresError } from "../src/store/postgres/pgTypes";

const connectionString = "postgres://secret-user:secret-pass@db.internal:5432/gptdba";

describe("describePostgresError", () => {
  it("redacts the connection string, user and password from driver messages", () => {
    const error = Object.assign(
      new Error(`password authentication failed for user "secret-user" via ${connectionString} (secret-pass)`),
      { code: "28P01" },
    );
    const text = describePostgresError(error, connectionString);

    expect(text).toContain("28P01");
    expect(text).not.toContain("secret-pass");
    expect(text).not.toContain("secret-user");
    expect(text).not.toContain(connectionString);
  });

  it("handles non-Error values and unparsable connection strings", () => {
    expect(describePostgresError("boom", "not a url")).toContain("boom");
  });
});

describe("createProfileMetadataStores warning", () => {
  it("never puts credentials in the fallback warning", async () => {
    const onWarning = vi.fn();
    await createProfileMetadataStores({
      connectionString,
      jsonRoot: "/tmp/unused-gptdba-json-root",
      createPool: () => ({
        query: vi.fn(),
        connect: vi.fn(async () => {
          throw new Error(`could not connect to ${connectionString} as secret-user`);
        }),
        end: vi.fn(async () => undefined),
      }),
      onWarning,
    });

    const warning = String(onWarning.mock.calls[0][0]);
    expect(warning).not.toContain("secret-pass");
    expect(warning).not.toContain("secret-user");
  });
});

describe("migratePostgresMetadataSchema timeouts", () => {
  it("bounds lock and statement time before taking the advisory lock", async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = { query: vi.fn(), connect: vi.fn(async () => client), end: vi.fn() };

    await migratePostgresMetadataSchema(pool as never, "gptdba_t");

    const lockIndex = statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"));
    const lockTimeout = statements.findIndex((sql) => /set local lock_timeout/i.test(sql));
    const statementTimeout = statements.findIndex((sql) => /set local statement_timeout/i.test(sql));
    expect(lockTimeout).toBeGreaterThanOrEqual(0);
    expect(statementTimeout).toBeGreaterThanOrEqual(0);
    expect(lockTimeout).toBeLessThan(lockIndex);
    expect(statementTimeout).toBeLessThan(lockIndex);
  });
});
