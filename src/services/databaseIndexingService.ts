import { ConnectionProfile, DatabaseMetadata, RelationalSchemaObjectMetadata, SchemaObjectMetadata } from "../domain/types";
import { DbAdapter } from "../adapters/dbAdapter";
import { DatabaseProfileSummary } from "../profiles/databaseProfiles";
import { SemanticOverlay, TableMetadataInput } from "../domain/semanticOverlay";
import { IngestionRun, MetadataStore, ProfileMetadataStores, toProfileMetadataStores } from "../store/metadataStore";
import { filterMetadataByExclusionRules } from "./metadataExclusionFilter";

export interface ActiveDatabaseProfileSource {
  getActiveProfile(): Promise<DatabaseProfileSummary | undefined>;
  getActivePassword(): Promise<string | undefined>;
  listProfiles(): Promise<DatabaseProfileSummary[]>;
  getPassword(profileId: string): Promise<string | undefined>;
  markProfileIndexed(profileId: string, indexedAt: string): Promise<DatabaseProfileSummary | undefined>;
}

export interface DbAdapterRegistry {
  get(adapterId: string): DbAdapter | undefined;
}

export interface DatabaseIndexResult {
  ok: boolean;
  message: string;
  durationMs?: number;
}

export interface TableMetadataOverlayWriter {
  saveTableMetadata(profileId: string, tableId: string, input: TableMetadataInput): Promise<unknown>;
  getOverlay?(profileId: string): Promise<SemanticOverlay>;
}

interface DatabaseIndexingClock {
  now(): number;
}

export class DatabaseIndexingService {
  private readonly stores: ProfileMetadataStores;

  constructor(
    private readonly profiles: ActiveDatabaseProfileSource,
    private readonly adapters: DbAdapterRegistry,
    stores: MetadataStore | ProfileMetadataStores,
    private readonly overlayStore?: TableMetadataOverlayWriter,
    private readonly clock: DatabaseIndexingClock = Date,
  ) {
    this.stores = toProfileMetadataStores(stores);
  }

  async indexActiveDatabase(): Promise<DatabaseIndexResult> {
    const startedAt = this.clock.now();
    const activeProfile = await this.profiles.getActiveProfile();
    if (!activeProfile) {
      return {
        ok: false,
        message: "No active database profile selected. Run GPTDBA: Add Database Profile, then GPTDBA: Set Active Database.",
      };
    }

    return this.indexResolvedProfile(activeProfile, () => this.profiles.getPassword(activeProfile.id), startedAt);
  }

  /** Indexes an explicit profile, independent of which profile is currently active. */
  async indexProfile(profileId: string): Promise<DatabaseIndexResult> {
    const startedAt = this.clock.now();
    const profile = (await this.profiles.listProfiles()).find((candidate) => candidate.id === profileId);
    if (!profile) {
      return { ok: false, message: `Database profile ${profileId} no longer exists.` };
    }

    return this.indexResolvedProfile(profile, () => this.profiles.getPassword(profileId), startedAt);
  }

  private async indexResolvedProfile(
    activeProfile: DatabaseProfileSummary,
    getPassword: () => Promise<string | undefined>,
    startedAt: number,
  ): Promise<DatabaseIndexResult> {
    const adapter = this.adapters.get(activeProfile.adapterId);
    if (!adapter) {
      return {
        ok: false,
        message: `No adapter is registered for ${activeProfile.adapterId}.`,
      };
    }

    const password = await getPassword();
    if (!password) {
      return {
        ok: false,
        message: `No password is stored for the active profile ${activeProfile.name}.`,
      };
    }

    const connectionProfile = toConnectionProfile(activeProfile);
    const connectionTest = await adapter.testConnection(connectionProfile, password);
    if (!connectionTest.ok) {
      return {
        ok: false,
        message: `Could not index ${activeProfile.name}: ${connectionTest.message}`,
      };
    }

    const metadata = await adapter.introspect(connectionProfile, password);
    const filtered = filterMetadataByExclusionRules(metadata, activeProfile.indexExclusions);
    const run = createIngestionRun(activeProfile);
    await this.stores.forProfile(activeProfile.id).saveMetadata(run, filtered.metadata);
    await this.normalizeCollectedTableUsage(activeProfile.id, filtered.metadata);
    await this.profiles.markProfileIndexed(activeProfile.id, run.completedAt ?? run.startedAt);
    const durationMs = this.clock.now() - startedAt;

    return {
      ok: true,
      message: `Indexed ${formatIndexedMetadataCounts(filtered.metadata)} from ${activeProfile.name}${formatExcludedTableCount(filtered.excludedTableCount)} in ${formatDuration(durationMs)}.`,
      durationMs,
    };
  }

  private async normalizeCollectedTableUsage(profileId: string, metadata: DatabaseMetadata): Promise<void> {
    if (!this.overlayStore) {
      return;
    }

    const collectedTables = metadata.objects.filter(isCollectedTable);
    const overlay = await this.overlayStore.getOverlay?.(profileId);
    const existingMetadataByTableId = new Map((overlay?.tableMetadata ?? []).map((tableMetadata) => [tableMetadata.tableId, tableMetadata]));
    for (const table of collectedTables) {
      const existing = existingMetadataByTableId.get(table.id);
      const usageStatus = table.rowCount === 0 || existing?.usageStatus === "inactive" ? "inactive" : "active";
      const input: TableMetadataInput = { usageStatus };

      if (usageStatus === "inactive") {
        input.note = existing?.note ?? (table.rowCount === 0 ? "row없음" : undefined);
      }

      await this.overlayStore.saveTableMetadata(profileId, table.id, input);
    }
  }
}

function isCollectedTable(table: SchemaObjectMetadata): table is RelationalSchemaObjectMetadata {
  return table.kind === "table";
}

function formatIndexedMetadataCounts(metadata: DatabaseMetadata): string {
  const tableKinds = ["table", "view", "procedure", "function", "package", "trigger", "sequence"] as const;
  const objectParts = tableKinds
    .map((kind) => {
      const count = metadata.objects.filter((table) => table.kind === kind).length;
      return count > 0 ? `${count} ${kind}${count === 1 ? "" : "s"}` : undefined;
    })
    .filter(Boolean);
  const columnCount = metadata.columns.length;
  return [...objectParts, `${columnCount} column${columnCount === 1 ? "" : "s"}`].join(", ").replace(/, ([^,]*)$/, " and $1");
}

function formatExcludedTableCount(count: number): string {
  return count > 0 ? `; excluded ${count} table${count === 1 ? "" : "s"}` : "";
}

function formatDuration(durationMs: number): string {
  const seconds = durationMs / 1000;
  if (seconds < 10 && !Number.isInteger(seconds)) {
    return `${seconds.toFixed(1)}s`;
  }

  return `${Math.round(seconds)}s`;
}

function createIngestionRun(activeProfile: DatabaseProfileSummary): IngestionRun {
  const timestamp = new Date().toISOString();
  return {
    id: `index:${activeProfile.id}:${Date.now()}`,
    startedAt: timestamp,
    completedAt: timestamp,
  };
}

function toConnectionProfile(profile: DatabaseProfileSummary): ConnectionProfile {
  return {
    id: profile.id,
    name: profile.name,
    adapterId: profile.adapterId,
    host: profile.host,
    port: profile.port,
    database: profile.database,
    username: profile.username,
  };
}
