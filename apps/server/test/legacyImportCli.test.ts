import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseImportArgs } from "../src/import/importCli";

describe("import:legacy argument parsing", () => {
  it("requires --map and accepts --root, --dry-run and --favorites-user", () => {
    expect(parseImportArgs(["--map", "m.json"])).toEqual({ map: "m.json", root: undefined, dryRun: false, favoritesUser: undefined });
    expect(parseImportArgs(["--map", "m.json", "--root", "/x/.gptdba", "--dry-run", "--favorites-user", "u"])).toEqual({ map: "m.json", root: "/x/.gptdba", dryRun: true, favoritesUser: "u" });
    expect(() => parseImportArgs([])).toThrow(/--map/);
    expect(() => parseImportArgs(["--map"])).toThrow(/--map/);
    expect(() => parseImportArgs(["--map", "m.json", "--bogus"])).toThrow(/--bogus/);
  });
});
