import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PgToolError, formatPgToolFailure, pgDumpArgs, pgRestoreArgs, pgToolEnv, runPgTool } from "../src/store/postgres/pgTools";

const URL_WITH_SECRET = "postgresql://app_user:s3cr%40t-pw@db.example:6543/appdb?sslmode=disable";

describe("pg tool command builder", () => {
  it("passes connection info through the environment, never argv", () => {
    const env = pgToolEnv(URL_WITH_SECRET, { PATH: "/bin", DATABASE_URL: URL_WITH_SECRET });
    const argv = [...pgDumpArgs("gptdba_x", "/tmp/a.dump"), ...pgRestoreArgs("/tmp/a.dump", "appdb")];

    expect(env).toMatchObject({ PGHOST: "db.example", PGPORT: "6543", PGUSER: "app_user", PGPASSWORD: "s3cr@t-pw", PGDATABASE: "appdb", PGSSLMODE: "disable", PATH: "/bin" });
    expect(env.DATABASE_URL).toBeUndefined();
    const joined = argv.join(" ");
    for (const secret of ["s3cr", "app_user", "db.example", "postgresql://"]) {
      expect(joined).not.toContain(secret);
    }
    expect(pgDumpArgs("s", "f")).toEqual(["-Fc", "-n", "s", "--no-owner", "--no-privileges", "-f", "f"]);
    expect(pgRestoreArgs("f", "appdb")).toEqual(["--exit-on-error", "--no-owner", "--no-privileges", "-d", "appdb", "f"]);
  });

  it("carries TLS verification settings (sslrootcert) to libpq tools", () => {
    const env = pgToolEnv("postgresql://u:p@postgres:5432/db?sslmode=verify-full&sslrootcert=/tmp/gptdba-db-ca.crt", { PGSSLROOTCERT: "/stale" });
    expect(env).toMatchObject({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "/tmp/gptdba-db-ca.crt" });
    // node-postgres only switch; libpq has no such parameter
    expect(pgToolEnv("postgresql://u:p@h/db?uselibpqcompat=true&sslmode=verify-ca", {}).PGSSLMODE).toBe("verify-ca");
  });

  it("rejects an unparsable URL without echoing it", () => {
    expect(() => pgToolEnv("not a url with secret pw", {})).toThrow(/invalid DATABASE_URL/);
    try {
      pgToolEnv("not a url with secret pw", {});
    } catch (error) {
      expect(String(error)).not.toContain("secret pw");
    }
  });
});

describe("pg tool failures", () => {
  it("formats a failure as operation + exit code, with stderr sanitized", () => {
    const text = formatPgToolFailure("pg_dump", 3, `pg_dump: error: connection to postgresql://u:hunter2@h/db failed password=hunter2`, ["hunter2"]);

    expect(text).toContain("pg_dump failed (exit 3)");
    expect(text).not.toContain("hunter2");
  });

  it("runPgTool never leaks the secret from env, argv or stderr into the thrown error", () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-pg-"));
    try {
      const fake = join(dir, "fake_dump");
      writeFileSync(fake, `#!/usr/bin/env node\nconsole.error("connection failed for " + process.env.PGPASSWORD + " via " + process.argv.slice(2).join(" "));\nprocess.exit(3);\n`);
      chmodSync(fake, 0o755);

      let caught: unknown;
      try {
        runPgTool(fake, "pg_dump", ["-n", "s"], { PGPASSWORD: "hunter2", PATH: process.env.PATH }, ["hunter2"]);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(PgToolError);
      expect((caught as PgToolError).exitCode).toBe(3);
      expect(String(caught)).toContain("pg_dump failed (exit 3)");
      expect(String(caught)).not.toContain("hunter2");
      expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught))).not.toContain("hunter2");
      expect(fake).not.toContain("hunter2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing binary by name only", () => {
    expect(() => runPgTool("/nonexistent/pg_dump", "pg_dump", [], {}, [])).toThrow(/pg_dump could not be started/);
  });
});
