import { normalizeDatabaseMetadata } from "../../domain/schemaObjects";
import { DatabaseMetadata } from "../../domain/types";
import { IngestionRun, MetadataNotIndexedError } from "../metadataStore";
import { SnapshotMetadataStore, StoredMetadata } from "../snapshotMetadataStore";
import { PgPoolLike, quoteSchemaName, withTransaction } from "./pgTypes";

/** Metadata snapshot of ONE profile. Every statement is scoped by `profile_id = $1`. */
export class PostgresMetadataStore extends SnapshotMetadataStore {
  private readonly schema: string;
  private cached?: { version: string; snapshot: StoredMetadata };

  constructor(
    private readonly pool: PgPoolLike,
    private readonly profileId: string,
    schemaName: string,
  ) {
    super();
    this.schema = quoteSchemaName(schemaName);
  }

  async saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void> {
    const completedAt = run.completedAt ?? new Date().toISOString();
    await withTransaction(this.pool, async (client) => {
      const inserted = await client.query(
        `insert into ${this.schema}.ingestion_runs (id, profile_id, started_at, completed_at, warnings)
         values ($1, $2, $3, $4, $5::jsonb)
         on conflict (id) do update
           set started_at = excluded.started_at, completed_at = excluded.completed_at, warnings = excluded.warnings
           where ${this.schema}.ingestion_runs.profile_id = excluded.profile_id
         returning id`,
        [run.id, this.profileId, run.startedAt, completedAt, JSON.stringify(run.warnings ?? [])],
      );
      if (inserted.rows.length === 0) {
        throw new Error(`Ingestion run ${run.id} already belongs to another profile.`);
      }

      await client.query(
        `insert into ${this.schema}.metadata_snapshots (profile_id, run_id, metadata, updated_at)
         values ($1, $2, $3::jsonb, now())
         on conflict (profile_id) do update
           set run_id = excluded.run_id, metadata = excluded.metadata, updated_at = excluded.updated_at`,
        [this.profileId, run.id, JSON.stringify(metadata)],
      );
    });
    this.cached = undefined;
  }

  protected async loadSnapshot(): Promise<StoredMetadata> {
    // Cheap version probe; another window may have re-indexed since our last load.
    const probe = await this.pool.query(
      `select run_id, updated_at::text as version from ${this.schema}.metadata_snapshots where profile_id = $1`,
      [this.profileId],
    );
    if (probe.rows.length === 0) {
      this.cached = undefined;
      throw new MetadataNotIndexedError(this.profileId);
    }

    const version = `${probe.rows[0].run_id}@${probe.rows[0].version}`;
    if (this.cached?.version === version) {
      return this.cached.snapshot;
    }

    const result = await this.pool.query(
      `select s.metadata, s.run_id, s.updated_at::text as version,
              r.started_at, r.completed_at, r.warnings
         from ${this.schema}.metadata_snapshots s
         join ${this.schema}.ingestion_runs r on r.id = s.run_id
        where s.profile_id = $1`,
      [this.profileId],
    );
    if (result.rows.length === 0) {
      this.cached = undefined;
      throw new MetadataNotIndexedError(this.profileId);
    }

    const row = result.rows[0];
    const warnings: string[] = Array.isArray(row.warnings) ? row.warnings : [];
    const snapshot: StoredMetadata = {
      profileId: this.profileId,
      run: {
        id: row.run_id,
        startedAt: toIso(row.started_at),
        ...(row.completed_at ? { completedAt: toIso(row.completed_at) } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      metadata: normalizeDatabaseMetadata(row.metadata),
    };
    this.cached = { version: `${row.run_id}@${row.version}`, snapshot };
    return snapshot;
  }
}

function toIso(value: Date | string | null): string {
  return value instanceof Date ? value.toISOString() : String(value ?? "");
}
