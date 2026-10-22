import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { importLegacy, LegacyImportReport } from "./legacyImporter";
import { DEFAULT_APP_SCHEMA, assertSchemaName } from "../store/postgres/migrate";
import { PostgresFavoriteRepository } from "../store/postgres/postgresFavoriteRepository";
import { PostgresMetadataRepository } from "../store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../store/postgres/postgresOverlayRepository";

export interface ImportCliArgs {
  map: string;
  root: string | undefined;
  dryRun: boolean;
  favoritesUser: string | undefined;
}

const USAGE = "usage: import:legacy --map <file.json> [--root <legacy .gptdba dir>] [--dry-run] [--favorites-user <user uuid>]";

export function parseImportArgs(argv: string[]): ImportCliArgs {
  const args: ImportCliArgs = { map: "", root: undefined, dryRun: false, favoritesUser: undefined };
  const value = (flag: string, index: number): string => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${flag} needs a value. ${USAGE}`);
    }
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] as string;
    if (flag === "--map") {
      args.map = value(flag, i);
      i += 1;
    } else if (flag === "--root") {
      args.root = value(flag, i);
      i += 1;
    } else if (flag === "--favorites-user") {
      args.favoritesUser = value(flag, i);
      i += 1;
    } else if (flag === "--dry-run") {
      args.dryRun = true;
    } else {
      throw new Error(`Unknown argument ${flag}. ${USAGE}`);
    }
  }
  if (args.map === "") {
    throw new Error(`--map is required. ${USAGE}`);
  }
  return args;
}

export interface ImportCliEnv {
  DATABASE_URL?: string;
  GPTDBA_SCHEMA?: string;
}

/** Runs the importer against the application database and returns the report (the caller prints it). */
export async function runImportCli(argv: string[], env: ImportCliEnv, cwd: string = process.cwd()): Promise<LegacyImportReport> {
  const args = parseImportArgs(argv);
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  let map: unknown;
  try {
    map = JSON.parse(await readFile(path.resolve(cwd, args.map), "utf8"));
  } catch {
    throw new Error("The --map file cannot be read as JSON");
  }
  if (typeof map !== "object" || map === null || Array.isArray(map)) {
    throw new Error("The --map file must be a JSON object: { legacyProfileId: connectionId }");
  }
  const schema = assertSchemaName(env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA);
  const pool = new Pool({ connectionString: url, max: 4 });
  try {
    return await importLegacy(
      {
        metadata: new PostgresMetadataRepository(pool, { schema }),
        overlays: new PostgresOverlayRepository(pool, { schema }),
        favorites: new PostgresFavoriteRepository(pool, { schema }),
        connectionExists: async (id) => ((await pool.query(`select 1 from "${schema}".connections where id = $1`, [id])).rowCount ?? 0) > 0,
      },
      { root: path.resolve(cwd, args.root ?? ".gptdba"), map: map as Record<string, string>, dryRun: args.dryRun, favoritesUserId: args.favoritesUser },
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runImportCli(process.argv.slice(2), process.env)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.totals.failed > 0 ? 1 : 0;
    })
    .catch((error: unknown) => {
      // Messages written in this module are operator-safe. Anything else (driver text may name hosts/users) is reduced to its code.
      const code = (error as { code?: unknown } | null)?.code;
      const own = error instanceof Error && /^(--|Unknown argument|DATABASE_URL|The --map|The map|The connection id|Invalid schema)/.test(error.message);
      console.error(`import failed${own ? `: ${(error as Error).message}` : typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code) ? ` (${code})` : ""}`);
      process.exit(1);
    });
}
