// tsc does not copy .sql files. Usage: node copy-migrations.mjs [srcDir] [destDir]
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.resolve(process.argv[2] ?? path.join(root, "src/store/postgres/migrations"));
const dest = path.resolve(process.argv[3] ?? path.join(root, "dist/store/postgres/migrations"));

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const file of readdirSync(src).filter((name) => name.endsWith(".sql"))) {
  cpSync(path.join(src, file), path.join(dest, file));
}
