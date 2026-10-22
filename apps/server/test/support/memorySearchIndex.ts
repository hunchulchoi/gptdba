import { SearchDocument } from "@gptdba/core";
import { InMemorySearchBackend } from "@gptdba/core/testing";
import type { SearchIndexStore } from "../../src/jobs/searchIndexer";

/** SearchIndexStore on the core reference backend, for stacks without PostgreSQL. */
export class MemorySearchIndex implements SearchIndexStore {
  readonly backend = new InMemorySearchBackend();
  private readonly keys = new Map<string, { collectionId: string; objectIds: Set<string> }>();

  async indexedCollectionId(connectionId: string): Promise<string | null> {
    return this.keys.get(connectionId)?.collectionId ?? null;
  }

  async replaceConnection(connectionId: string, collectionId: string, batches: AsyncIterable<SearchDocument[]>): Promise<void> {
    const objectIds = new Set<string>();
    const staged: SearchDocument[] = [];
    for await (const batch of batches) {
      staged.push(...batch);
    }
    const previous = this.keys.get(connectionId);
    await this.backend.index(staged);
    staged.forEach((doc) => objectIds.add(doc.objectId));
    await this.backend.remove([...(previous?.objectIds ?? [])].filter((id) => !objectIds.has(id)).map((objectId) => ({ connectionId, objectId })));
    this.keys.set(connectionId, { collectionId, objectIds });
  }
}
