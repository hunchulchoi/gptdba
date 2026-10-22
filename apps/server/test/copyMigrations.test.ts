import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledMigrationsDir, loadMigrations } from "../src/store/postgres/migrate";

describe("build step: copy migrations", () => {
  it("copies the .sql files next to the compiled code so loadMigrations works from dist", () => {
    const out = mkdtempSync(join(tmpdir(), "gptdba-dist-"));
    const dest = join(out, "migrations");

    execFileSync("node", [join(__dirname, "../scripts/copy-migrations.mjs"), bundledMigrationsDir(), dest]);

    expect(existsSync(join(dest, "0001_init.sql"))).toBe(true);
    expect(readFileSync(join(dest, "0001_init.sql"), "utf8")).toBe(readFileSync(join(bundledMigrationsDir(), "0001_init.sql"), "utf8"));
    expect(loadMigrations(dest).map((m) => m.checksum.toString("hex"))).toEqual(loadMigrations().map((m) => m.checksum.toString("hex")));
  });

  it("removes stale files in the destination", () => {
    const out = mkdtempSync(join(tmpdir(), "gptdba-dist-"));
    writeFileSync(join(out, "0099_old.sql"), "select 1;");

    execFileSync("node", [join(__dirname, "../scripts/copy-migrations.mjs"), bundledMigrationsDir(), out]);

    expect(existsSync(join(out, "0099_old.sql"))).toBe(false);
  });
});
