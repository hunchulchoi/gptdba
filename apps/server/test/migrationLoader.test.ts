import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSchemaName,
  bundledMigrationsDir,
  compareVersions,
  expectedSchemaVersion,
  loadMigrations,
  quoteIdent,
} from "../src/store/postgres/migrate";

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gptdba-mig-"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

describe("migration files", () => {
  it("loads the bundled migrations: contiguous from 1, named, with a sha256 checksum", () => {
    const migrations = loadMigrations();

    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations.map((m) => m.version)).toEqual(migrations.map((_, i) => i + 1));
    expect(migrations[0]).toMatchObject({ version: 1, name: "init", noTransaction: false });
    expect(migrations[0].checksum).toHaveLength(32);
    expect(expectedSchemaVersion()).toBe(migrations.length);
    expect(bundledMigrationsDir()).toMatch(/migrations$/);
  });

  it("changes the checksum when the file changes", () => {
    const a = loadMigrations(dirWith({ "0001_x.sql": "select 1;" }))[0];
    const b = loadMigrations(dirWith({ "0001_x.sql": "select 2;" }))[0];

    expect(a.checksum.equals(b.checksum)).toBe(false);
  });

  it("reads the no-transaction and statement-timeout directives from the header", () => {
    const [m] = loadMigrations(
      dirWith({ "0001_idx.sql": "-- gptdba:no-transaction\n-- gptdba:statement-timeout=600s\ncreate index concurrently i on t (a);" }),
    );

    expect(m).toMatchObject({ noTransaction: true, statementTimeoutMs: 600_000 });
  });

  it("refuses gaps, duplicates and badly named files", () => {
    expect(() => loadMigrations(dirWith({ "0001_a.sql": "select 1", "0003_c.sql": "select 1" }))).toThrow(/0002/);
    expect(() => loadMigrations(dirWith({ "0001_a.sql": "select 1", "0001_b.sql": "select 1" }))).toThrow(/duplicate/i);
    expect(() => loadMigrations(dirWith({ "init.sql": "select 1" }))).toThrow(/name/i);
    expect(() => loadMigrations(dirWith({ "0002_a.sql": "select 1" }))).toThrow(/0001/);
  });

  it("ignores non-sql files", () => {
    expect(loadMigrations(dirWith({ "0001_a.sql": "select 1", "README.md": "x" }))).toHaveLength(1);
  });
});

describe("identifiers and versions", () => {
  it("accepts lowercase identifiers and quotes them", () => {
    expect(assertSchemaName("gptdba")).toBe("gptdba");
    expect(quoteIdent("gptdba_test_ab12")).toBe('"gptdba_test_ab12"');
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
  });

  it.each(["", "Gptdba", "a-b", "a b", '"x"', "x;drop", "1abc", "a".repeat(64), "pg_catalog", "public"])(
    "rejects schema name %j",
    (name) => {
      expect(() => assertSchemaName(name)).toThrow();
    },
  );

  it("compares dotted versions numerically", () => {
    expect(compareVersions("0.8.7", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("0.5", "0.5.0")).toBe(0);
    expect(compareVersions("0.4.9", "0.5.0")).toBeLessThan(0);
  });
});
