import {
  AuthUser,
  CollectionDetailDto,
  CollectionJobStore,
  CollectionListResponse,
  CollectionPhase,
  CollectionRecord,
  CollectionSummaryDto,
  ConnectionRepository,
  ExclusionRulesResponse,
  NotFoundError,
  PermissionService,
  StartCollectionResponse,
  UserRepository,
  normalizeExclusionRules,
  readExclusionRules,
} from "@gptdba/core";
import type { CollectionRunner } from "../jobs/collectionRunner";

export const DEFAULT_COLLECTION_PAGE = 20;

export interface CollectionServiceDeps {
  runner: CollectionRunner;
  jobs: CollectionJobStore;
  connections: Pick<ConnectionRepository, "get" | "update">;
  permissions: PermissionService;
  users: Pick<UserRepository, "getById">;
}

/** Collection lifecycle and exclusion rules. Each method asserts the right again (the route guard already did). */
export class CollectionService {
  constructor(private readonly deps: CollectionServiceDeps) {}

  async start(actor: AuthUser, connectionId: string): Promise<StartCollectionResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "collect");
    const record = await this.deps.runner.start(connectionId, actor.id);
    return { collectionId: record.id, status: "pending" };
  }

  async list(actor: AuthUser, connectionId: string, options: { limit?: number; cursor?: string }): Promise<CollectionListResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const page = await this.deps.jobs.list(connectionId, { limit: options.limit ?? DEFAULT_COLLECTION_PAGE, ...(options.cursor === undefined ? {} : { cursor: options.cursor }) });
    const logins = new Map<string, string | null>();
    const collections: CollectionSummaryDto[] = [];
    for (const record of page.items) {
      collections.push(await this.summary(record, logins));
    }
    return { connectionId, collections, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  }

  async get(actor: AuthUser, connectionId: string, collectionId: string): Promise<CollectionDetailDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.detail(await this.mustGet(connectionId, collectionId));
  }

  async cancel(actor: AuthUser, connectionId: string, collectionId: string): Promise<CollectionDetailDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "collect");
    return this.detail(await this.deps.runner.cancel(connectionId, collectionId));
  }

  async setPinned(actor: AuthUser, connectionId: string, collectionId: string, pinned: boolean): Promise<CollectionDetailDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    return this.detail(await this.deps.jobs.setPinned(connectionId, collectionId, pinned));
  }

  async getExclusions(actor: AuthUser, connectionId: string): Promise<ExclusionRulesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const record = await this.deps.connections.get(connectionId);
    if (!record) {
      throw new NotFoundError("Connection");
    }
    return { connectionId, ...readExclusionRules(record.options) };
  }

  /**
   * Replaces the rules (kept in `connections.options.indexExclusions`, other options untouched). They apply to the
   * next collection; published collections are not rewritten.
   */
  async setExclusions(actor: AuthUser, connectionId: string, input: unknown): Promise<ExclusionRulesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    const rules = normalizeExclusionRules(input);
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection");
    }
    await this.deps.connections.update(connectionId, { options: { ...record.options, indexExclusions: rules } });
    return { connectionId, ...rules };
  }

  private async mustGet(connectionId: string, collectionId: string): Promise<CollectionRecord> {
    const record = await this.deps.jobs.get(connectionId, collectionId);
    if (!record) {
      throw new NotFoundError("Collection", collectionId);
    }
    return record;
  }

  private phase(record: CollectionRecord): CollectionPhase {
    switch (record.status) {
      case "succeeded":
        return "done";
      case "failed":
        return "failed";
      case "pending":
        return this.deps.runner.phaseOf(record.id) ?? "queued";
      default:
        return this.deps.runner.phaseOf(record.id) ?? "collecting";
    }
  }

  private async summary(record: CollectionRecord, logins = new Map<string, string | null>()): Promise<CollectionSummaryDto> {
    let requestedBy: CollectionSummaryDto["requestedBy"] = null;
    if (record.requestedBy !== null) {
      if (!logins.has(record.requestedBy)) {
        logins.set(record.requestedBy, (await this.deps.users.getById(record.requestedBy))?.login ?? null);
      }
      requestedBy = { id: record.requestedBy, login: logins.get(record.requestedBy) ?? null };
    }
    return {
      id: record.id,
      connectionId: record.connectionId,
      status: record.status,
      phase: this.phase(record),
      requestedBy,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      publishedAt: record.publishedAt,
      pinned: record.pinned,
      adapterId: record.adapterId,
      serverVersion: record.serverVersion,
      counts:
        record.status === "succeeded" && record.objectCount !== null
          ? { objects: record.objectCount, columns: record.columnCount ?? 0, foreignKeys: record.foreignKeyCount ?? 0 }
          : null,
      errorCode: record.errorCode,
      errorMessage: record.errorMessage,
      source: record.source,
    };
  }

  private async detail(record: CollectionRecord): Promise<CollectionDetailDto> {
    return { ...(await this.summary(record)), warnings: record.warnings };
  }
}
