import { randomUUID } from "node:crypto";
import { CollectionInProgressError, InvalidArgumentError, NotFoundError } from "../errors";
import type { CollectionFailure, CollectionJobStore, CollectionPage, CollectionRecord } from "../ports/collectionJobs";
import type { InMemoryMetadataRepository } from "./inMemoryMetadataRepository";

const DEFAULT_LIMIT = 50;

const isActive = (record: CollectionRecord): boolean => record.status === "pending" || record.status === "running";

/** Reference CollectionJobStore. Publishing is observed through the in-memory metadata repository. */
export class InMemoryCollectionJobStore implements CollectionJobStore {
  private readonly records = new Map<string, CollectionRecord>();
  private clock = 0;

  constructor(metadata: InMemoryMetadataRepository) {
    metadata.onPublish((published) => {
      const record = this.records.get(published.run.id);
      if (!record || record.connectionId !== published.connectionId || !isActive(record)) {
        return;
      }
      Object.assign(record, {
        status: "succeeded",
        startedAt: record.startedAt ?? published.run.startedAt,
        finishedAt: published.run.completedAt ?? new Date().toISOString(),
        publishedAt: published.run.completedAt ?? new Date().toISOString(),
        objectCount: published.objectCount,
        columnCount: published.columnCount,
        foreignKeyCount: published.foreignKeyCount,
        serverVersion: published.serverVersion ?? null,
        warnings: published.run.warnings ?? [],
      } satisfies Partial<CollectionRecord>);
    });
  }

  async reserve(connectionId: string, input: { requestedBy: string | null; adapterId: string }): Promise<CollectionRecord> {
    const active = [...this.records.values()].find((record) => record.connectionId === connectionId && isActive(record));
    if (active) {
      throw new CollectionInProgressError(active.id);
    }
    // Strictly increasing timestamps keep "newest first" deterministic when several runs start within a millisecond.
    this.clock = Math.max(this.clock + 1, Date.now());
    const record: CollectionRecord = {
      id: randomUUID(),
      connectionId,
      status: "pending",
      requestedBy: input.requestedBy,
      createdAt: new Date(this.clock).toISOString(),
      startedAt: null,
      finishedAt: null,
      publishedAt: null,
      pinned: false,
      adapterId: input.adapterId,
      serverVersion: null,
      objectCount: null,
      columnCount: null,
      foreignKeyCount: null,
      errorCode: null,
      errorMessage: null,
      warnings: [],
      source: "adapter",
    };
    this.records.set(record.id, record);
    return { ...record };
  }

  async markRunning(connectionId: string, collectionId: string): Promise<boolean> {
    const record = this.find(connectionId, collectionId);
    if (!record || record.status !== "pending") {
      return false;
    }
    record.status = "running";
    record.startedAt = new Date().toISOString();
    return true;
  }

  async markFailed(connectionId: string, collectionId: string, failure: CollectionFailure): Promise<boolean> {
    const record = this.find(connectionId, collectionId);
    if (!record || !isActive(record)) {
      return false;
    }
    Object.assign(record, { status: "failed", finishedAt: new Date().toISOString(), errorCode: failure.code, errorMessage: failure.message });
    return true;
  }

  async get(connectionId: string, collectionId: string): Promise<CollectionRecord | undefined> {
    const record = this.find(connectionId, collectionId);
    return record ? structuredClone(record) : undefined;
  }

  async list(connectionId: string, options: { limit?: number; cursor?: string } = {}): Promise<CollectionPage> {
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    const limit = options.limit ?? DEFAULT_LIMIT;
    const sorted = [...this.records.values()]
      .filter((record) => record.connectionId === connectionId)
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
      .filter((record) => after === undefined || record.createdAt < after.createdAt || (record.createdAt === after.createdAt && record.id < after.id));
    const items = sorted.slice(0, limit).map((record) => structuredClone(record));
    const last = items[items.length - 1];
    return { items, ...(sorted.length > limit && last ? { nextCursor: encodeCursor(last) } : {}) };
  }

  async setPinned(connectionId: string, collectionId: string, pinned: boolean): Promise<CollectionRecord> {
    const record = this.find(connectionId, collectionId);
    if (!record) {
      throw new NotFoundError("Collection", collectionId);
    }
    if (pinned && record.status !== "succeeded") {
      throw new InvalidArgumentError("Only a published collection can be pinned");
    }
    record.pinned = pinned;
    return structuredClone(record);
  }

  async abandonOrphans(): Promise<number> {
    let count = 0;
    for (const record of this.records.values()) {
      if (isActive(record)) {
        Object.assign(record, { status: "failed", finishedAt: new Date().toISOString(), errorCode: "ABANDONED", errorMessage: "Collection did not finish and was abandoned" });
        count += 1;
      }
    }
    return count;
  }

  private find(connectionId: string, collectionId: string): CollectionRecord | undefined {
    const record = this.records.get(collectionId);
    return record && record.connectionId === connectionId ? record : undefined;
  }
}

function encodeCursor(record: CollectionRecord): string {
  return Buffer.from(JSON.stringify({ t: record.createdAt, i: record.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { t?: unknown; i?: unknown };
    if (typeof parsed.t === "string" && typeof parsed.i === "string") {
      return { createdAt: parsed.t, id: parsed.i };
    }
  } catch {
    // fall through
  }
  throw new InvalidArgumentError("Invalid cursor");
}
