import type { MetadataRepository } from "@gptdba/core";
import type { ClassificationStore } from "./classificationStore";

const DEFAULT_PAGE_SIZE = 1000;

/**
 * Deletes the stored classifications of objects that are not in the connection's latest collection (GPTWEB-33 §5).
 * Reads the object ids of the latest collection (pinned), then deletes only rows last written before the cleanup started,
 * so a row written meanwhile (a request or a result for an object of a collection published in between) is kept.
 * Plain reads, no snapshot: this runs in the background after every collection and must not hold a pool client while it pages.
 */
export async function cleanupMissingClassifications(deps: { metadata: MetadataRepository; classifications: Pick<ClassificationStore, "deleteMissing">; pageSize?: number }, connectionId: string): Promise<number> {
  const cutoff = new Date().toISOString();
  const reader = deps.metadata.forConnection(connectionId);
  const latest = await reader.getLatestCollection();
  if (latest === undefined) {
    return 0;
  }
  const keep: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await reader.listSchemaObjects({ collectionId: latest.id, limit: deps.pageSize ?? DEFAULT_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
    keep.push(...page.data.map((object) => object.id));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return deps.classifications.deleteMissing(connectionId, keep, { before: cutoff });
}
