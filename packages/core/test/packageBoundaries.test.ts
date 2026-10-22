import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "dist") {
      return [];
    }
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("packages/* boundaries", () => {
  it("never import fastify, react, vscode or node:fs", () => {
    const forbidden = /from\s+["'](fastify|react|react-dom|vscode|node:fs|fs|node:fs\/promises|fs\/promises)["']|require\(["'](fastify|react|vscode|fs)["']\)/;
    const packagesDir = join(__dirname, "../..");
    for (const pkg of readdirSync(packagesDir)) {
      const src = join(packagesDir, pkg, "src");
      if (!statSync(join(packagesDir, pkg)).isDirectory()) {
        continue;
      }
      let files: string[] = [];
      try {
        files = sources(src);
      } catch {
        continue;
      }
      for (const file of files) {
        expect(readFileSync(file, "utf8").split("\n").filter((line) => forbidden.test(line)), file).toEqual([]);
      }
    }
  });
});
