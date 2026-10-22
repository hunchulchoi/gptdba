import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeDatabaseMetadata } from "../domain/schemaObjects";
import { DatabaseMetadata } from "../domain/types";
import { IngestionRun } from "./metadataStore";
import { SnapshotMetadataStore, StoredMetadata } from "./snapshotMetadataStore";

export interface JsonMetadataStoreOptions {
  /** Profile that owns this store. When set, files owned by another profile are rejected. */
  profileId?: string;
  /** Runs once, before the first read (used for legacy snapshot migration). */
  beforeFirstLoad?: () => Promise<void>;
}

export class MetadataProfileMismatchError extends Error {
  constructor(
    readonly expectedProfileId: string,
    readonly actualProfileId: string | undefined,
  ) {
    super(
      `Metadata snapshot belongs to profile ${actualProfileId ?? "(unknown)"}, not ${expectedProfileId}. Re-index this profile.`,
    );
    this.name = "MetadataProfileMismatchError";
  }
}

export class JsonMetadataStore extends SnapshotMetadataStore {
  private readonly filePath: string;
  private readonly profileId?: string;
  private readonly beforeFirstLoad?: () => Promise<void>;
  private prepared?: Promise<void>;

  constructor(
    private readonly directory: string,
    options: JsonMetadataStoreOptions = {},
  ) {
    super();
    this.filePath = join(directory, "metadata.json");
    this.profileId = options.profileId;
    this.beforeFirstLoad = options.beforeFirstLoad;
  }

  async saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void> {
    // Wait for an in-flight migration so it cannot publish after this save. A migration that
    // has not started yet will see the fresh file and skip itself.
    await this.prepared?.catch(() => undefined);
    await mkdir(this.directory, { recursive: true });
    const stored: StoredMetadata = {
      ...(this.profileId ? { profileId: this.profileId } : {}),
      run: { ...run, completedAt: run.completedAt ?? new Date().toISOString() },
      metadata,
    };
    await writeJsonAtomically(this.filePath, JSON.stringify(stored, null, 2));
  }

  private prepare(): Promise<void> {
    this.prepared ??= (this.beforeFirstLoad?.() ?? Promise.resolve()).catch((error: unknown) => {
      // Allow the next call to retry after a transient failure.
      this.prepared = undefined;
      throw error;
    });
    return this.prepared;
  }

  protected async loadSnapshot(): Promise<StoredMetadata> {
    await this.prepare();
    const stored = JSON.parse(await readFile(this.filePath, "utf8")) as StoredMetadata;
    stored.metadata = normalizeDatabaseMetadata(stored.metadata);
    if (this.profileId && stored.profileId !== this.profileId) {
      throw new MetadataProfileMismatchError(this.profileId, stored.profileId);
    }

    return stored;
  }
}

/** Publishes a file atomically: write a temp file in the same directory, then rename over the target. */
export async function writeJsonAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

