import { Pool } from "pg";
import { PostgresUserRepository } from "../store/postgres/postgresUserRepository";
import { DEFAULT_APP_SCHEMA } from "../store/postgres/migrate";
import { parseUserCreateArgs, readPasswordFromStream, runUserCreate } from "./userCreate";

/** Reads a line from the TTY without echoing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\u0003") {
          stdin.setRawMode(false);
          reject(new Error("Cancelled"));
          return;
        }
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else {
          value += char;
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    return readPasswordFromStream(process.stdin);
  }
  const first = await promptHidden("Password: ");
  const second = await promptHidden("Repeat password: ");
  if (first !== second) {
    throw new Error("Passwords do not match");
  }
  return first;
}

async function main(): Promise<void> {
  const args = parseUserCreateArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const password = await readPassword();
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const users = new PostgresUserRepository(pool, { schema: process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA });
    const created = await runUserCreate({ users, args, password });
    console.log(`created user ${created.login} (${created.id})${created.isSystemAdmin ? " [system admin]" : ""}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "user creation failed");
  process.exit(1);
});
