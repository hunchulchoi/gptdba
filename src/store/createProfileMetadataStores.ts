import { JsonProfileMetadataStores } from "./jsonProfileMetadataStores";
import { ProfileMetadataStores } from "./metadataStore";
import { migratePostgresMetadataSchema } from "./postgres/migrations";
import { describePostgresError, PgPoolLike } from "./postgres/pgTypes";
import { PostgresProfileMetadataStores } from "./postgres/postgresProfileMetadataStores";

export interface CreateProfileMetadataStoresOptions {
  /** PostgreSQL connection string. Unset/blank selects JSON storage. */
  connectionString?: string;
  jsonRoot: string;
  schemaName?: string;
  createPool: (connectionString: string) => PgPoolLike;
  /** Called with a secret-free message when PostgreSQL was requested but unusable. */
  onWarning?: (message: string) => void;
}

export interface ProfileMetadataStoresHandle {
  stores: ProfileMetadataStores;
  mode: "postgres" | "json";
  /** Releases the connection pool (no-op for JSON). */
  close(): Promise<void>;
}

/** Chooses PostgreSQL when configured and reachable (after migrating), otherwise JSON files. */
export async function createProfileMetadataStores(options: CreateProfileMetadataStoresOptions): Promise<ProfileMetadataStoresHandle> {
  const connectionString = options.connectionString?.trim();
  if (connectionString) {
    let pool: PgPoolLike | undefined;
    try {
      pool = options.createPool(connectionString);
      await migratePostgresMetadataSchema(pool, options.schemaName);
      const readyPool = pool;
      return {
        stores: new PostgresProfileMetadataStores(readyPool, options.schemaName),
        mode: "postgres",
        close: async () => {
          await readyPool.end?.();
        },
      };
    } catch (error) {
      await pool?.end?.().catch(() => undefined);
      const reason = describePostgresError(error, connectionString);
      options.onWarning?.(`Metadata database unavailable, using local JSON storage instead: ${reason}`);
    }
  }

  return { stores: new JsonProfileMetadataStores(options.jsonRoot), mode: "json", close: async () => undefined };
}
