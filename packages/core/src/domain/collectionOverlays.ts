import { isRelationalObject } from "./schemaObjects";
import { resolveCollectedTableUsage, TableMetadataInput, TableUsageStatus, UsageStatusSource } from "./semanticOverlay";
import { DatabaseMetadata, SchemaObjectKind } from "./types";

/** The stored usage fields of an existing object overlay (all the plan needs to know about it). */
export interface ExistingObjectUsage extends Pick<TableMetadataInput, "usageStatus" | "usageStatusSource" | "note"> {
  objectId: string;
  version: number;
}

/** One auto-overlay write caused by a collection. `note` is the final note; absent = leave the stored one. */
export interface CollectedUsageChange {
  objectId: string;
  objectKind: SchemaObjectKind;
  /** `null` = create the overlay, otherwise the version the plan was made against. */
  expectedVersion: number | null;
  usageStatus: TableUsageStatus;
  usageStatusSource: UsageStatusSource;
  /** Final note; `""` means the stale auto note must be cleared. */
  note?: string;
}

/**
 * GPTWEB-3 at publish time: decides the auto usage-status writes for the tables/views of a finished collection.
 * Manual statuses and unknown row counts are never touched (see `resolveCollectedTableUsage`); a stored state that
 * already equals the result produces no change, so re-collecting does not churn versions or history.
 */
export function planCollectedUsageOverlays(objects: DatabaseMetadata["objects"], existing: readonly ExistingObjectUsage[]): CollectedUsageChange[] {
  const byId = new Map(existing.map((overlay) => [overlay.objectId, overlay]));
  const changes: CollectedUsageChange[] = [];
  for (const object of objects) {
    if (!isRelationalObject(object)) {
      continue;
    }
    const current = byId.get(object.id);
    const decision = resolveCollectedTableUsage(current, object.rowCount);
    if (decision === undefined || decision.usageStatus === undefined || decision.usageStatusSource === undefined) {
      continue;
    }
    const sameState =
      current !== undefined &&
      current.usageStatus === decision.usageStatus &&
      current.usageStatusSource === decision.usageStatusSource &&
      (decision.note === undefined || decision.note === (current.note ?? ""));
    if (sameState) {
      continue;
    }
    changes.push({
      objectId: object.id,
      objectKind: object.kind,
      expectedVersion: current?.version ?? null,
      usageStatus: decision.usageStatus,
      usageStatusSource: decision.usageStatusSource,
      ...(decision.note === undefined ? {} : { note: decision.note }),
    });
  }
  return changes;
}
