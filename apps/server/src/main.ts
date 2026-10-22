import { createPostgresHealthProbe } from "./postgresHealthProbe";
import { buildServer } from "./server";
import { installShutdown } from "./shutdown";

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const app = buildServer({ healthCheck: createPostgresHealthProbe(databaseUrl) });
  installShutdown(app);
  await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
  console.log(`gptdba server listening on :${port}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "startup failed");
  process.exit(1);
});
