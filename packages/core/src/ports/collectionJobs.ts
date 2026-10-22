export type CollectionStatus = "pending" | "running" | "succeeded" | "failed";

/** One collection run as the job store sees it: lifecycle, counts of what was published, and the safe failure. */
export interface CollectionRecord {
  id: string;
  connectionId: string;
  status: CollectionStatus;
  /** User id of whoever started it; null for system/imported runs or a removed user. */
  requestedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  publishedAt: string | null;
  pinned: boolean;
  adapterId: string;
  serverVersion: string | null;
  objectCount: number | null;
  columnCount: number | null;
  foreignKeyCount: number | null;
  /** Safe code only (see classifyCollectionFailure). */
  errorCode: string | null;
  /** Fixed text for the code; never driver output. */
  errorMessage: string | null;
  warnings: string[];
  source: "adapter" | "import";
}

export interface CollectionFailure {
  code: string;
  message: string;
}

export interface CollectionPage {
  items: CollectionRecord[];
  /** Opaque; pass back as `cursor`. Absent on the last page. */
  nextCursor?: string;
}

/**
 * Lifecycle of collection runs (pending -> running -> succeeded | failed). Publishing (`succeeded`) is NOT done here:
 * it happens inside `MetadataRepository.saveCollection(..., { collectionId })` so data and status change in one
 * transaction. At most one pending/running run per connection exists at any time.
 */
export interface CollectionJobStore {
  /** Takes the connection's single active slot. Throws CollectionInProgressError when one is pending/running. */
  reserve(connectionId: string, input: { requestedBy: string | null; adapterId: string }): Promise<CollectionRecord>;
  /** pending -> running. False when the run is no longer pending (cancelled meanwhile). */
  markRunning(connectionId: string, collectionId: string): Promise<boolean>;
  /** pending|running -> failed. False when the run already finished. */
  markFailed(connectionId: string, collectionId: string, failure: CollectionFailure): Promise<boolean>;
  get(connectionId: string, collectionId: string): Promise<CollectionRecord | undefined>;
  /** Newest first. */
  list(connectionId: string, options?: { limit?: number; cursor?: string }): Promise<CollectionPage>;
  /** Only a succeeded run can be pinned (InvalidArgumentError otherwise); unknown run is NotFoundError. */
  setPinned(connectionId: string, collectionId: string, pinned: boolean): Promise<CollectionRecord>;
  /**
   * Fails every pending/running run with ABANDONED. For process start: the previous process died, so nothing it
   * left active can still be running (single-instance deployment). Returns how many were abandoned.
   */
  abandonOrphans(): Promise<number>;
}
