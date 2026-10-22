import { Pool } from "pg";
import { EnvelopeSecretVault, PasswordAuthProvider, SessionService, keyRingFromEnv } from "@gptdba/core";
import { loadAuthConfig } from "./http/authConfig";
import { loggerOptions } from "./http/logging";
import { PostgresConnectionRepository } from "./store/postgres/postgresConnectionRepository";
import { PostgresGrantRepository } from "./store/postgres/postgresGrantRepository";
import { PostgresPermissionService } from "./store/postgres/postgresPermissionService";
import { PostgresSessionStore } from "./store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "./store/postgres/postgresUserRepository";
import { createPostgresHealthProbe } from "./postgresHealthProbe";
import { buildServer } from "./server";
import { installShutdown } from "./shutdown";
import { DEFAULT_APP_SCHEMA, createApplicationPool, runMigrations } from "./store/postgres/migrate";
import { createPostgresSchemaVersionCheck } from "./store/postgres/schemaVersionCheck";

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  // Refuse to start without a master key: connection passwords could not be stored or opened. Errors name the
  // variable, never its value.
  const vault = new EnvelopeSecretVault(keyRingFromEnv(process.env));
  const authConfig = loadAuthConfig(process.env);
  const schema = process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA;
  if (process.argv.includes("--migrate-on-start")) {
    // Development convenience only; production runs `npm run migrate` as a deploy step.
    if (process.env.NODE_ENV === "production") {
      throw new Error("--migrate-on-start is not allowed in production");
    }
    const migrator = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await runMigrations(migrator, { schema });
    } finally {
      await migrator.end();
    }
  }
  const pool = await createApplicationPool(databaseUrl, { schema });
  const storeOptions = { schema };
  const users = new PostgresUserRepository(pool, storeOptions);
  const app = buildServer({
    healthCheck: createPostgresHealthProbe(databaseUrl),
    schemaVersionCheck: createPostgresSchemaVersionCheck(pool, { schema }),
    logger: loggerOptions({ level: process.env.LOG_LEVEL ?? "info" }),
    trustProxy: authConfig.trustProxy,
    auth: {
      authProvider: new PasswordAuthProvider({ users }),
      sessions: new SessionService({ store: new PostgresSessionStore(pool, storeOptions), users, idleTimeoutMs: authConfig.idleTimeoutMs, absoluteTimeoutMs: authConfig.absoluteTimeoutMs }),
      users,
      permissions: new PostgresPermissionService(pool, storeOptions),
      connections: new PostgresConnectionRepository(pool, vault, storeOptions),
      grants: new PostgresGrantRepository(pool, storeOptions),
      allowedOrigins: authConfig.allowedOrigins,
      cookieSecure: authConfig.cookieSecure,
    },
  });
  app.addHook("onClose", async () => {
    await pool.end();
  });
  installShutdown(app);
  await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
  app.log.info(`gptdba server listening on :${port}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "startup failed");
  process.exit(1);
});
