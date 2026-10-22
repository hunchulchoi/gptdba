import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe("web imports from @gptdba/core", () => {
  it("are type-only (core is CJS; a runtime import through the workspace link breaks Vite dev)", () => {
    for (const file of sources(join(__dirname, "../src"))) {
      const offending = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => /from\s+["']@gptdba\/core["']/.test(line) && !/^\s*import\s+type\b/.test(line));
      expect(offending, file).toEqual([]);
    }
  });
});
