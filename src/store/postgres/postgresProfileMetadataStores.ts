import { MetadataStore, ProfileMetadataStores } from "../metadataStore";
import { PostgresMetadataStore } from "./postgresMetadataStore";
import { DEFAULT_METADATA_SCHEMA, PgPoolLike, quoteSchemaName } from "./pgTypes";

/** PostgreSQL-backed per-profile metadata stores (shared app-storage schema, see migrations.ts). */
export class PostgresProfileMetadataStores implements ProfileMetadataStores {
  private readonly cache = new Map<string, MetadataStore>();

  constructor(
    private readonly pool: PgPoolLike,
    private readonly schemaName: string = DEFAULT_METADATA_SCHEMA,
  ) {
    quoteSchemaName(schemaName);
  }

  forProfile(profileId: string): MetadataStore {
    let store = this.cache.get(profileId);
    if (!store) {
      store = new PostgresMetadataStore(this.pool, profileId, this.schemaName);
      this.cache.set(profileId, store);
    }

    return store;
  }
}
