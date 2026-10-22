import { readFileSync } from "node:fs";
import { join } from "node:path";

export type AcceptanceDialect = "postgres" | "mariadb" | "oracle";

/** Reads `<dialect>.sql`, fills `${S}` and splits on lines that are exactly `-- /` (comment-only chunks are dropped). */
export function acceptanceStatements(dialect: AcceptanceDialect, schema: string): string[] {
  const text = readFileSync(join(__dirname, `${dialect}.sql`), "utf8").replace(/\$\{S\}/g, schema);
  return text
    .split(/^-- \/\s*$/m)
    .map((chunk) => chunk.split("\n").filter((line) => !line.startsWith("--")).join("\n").trim())
    .filter((chunk) => chunk.length > 0);
}
