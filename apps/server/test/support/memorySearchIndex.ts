import { SearchDocument } from "@gptdba/core";
import { InMemorySearchBackend } from "@gptdba/core/testing";
import type { SearchIndexStore } from "../../src/jobs/searchIndexer";

/** SearchIndexStore on the core reference backend, for stacks without PostgreSQL. */
export class MemorySearchIndex implements SearchIndexStore {
  readonly backend = new InMemorySearchBackend();
  private readonly keys = new Map<string, { collectionId: string; objectIds: Set<string> }>();
  private readonly written = new Map<string, Map<string, number>>();

  private touch(connectionId: string, objectIds: Iterable<string>): void {
    const times = this.written.get(connectionId) ?? new Map<string, number>();
    for (const id of objectIds) {
      times.set(id, Date.now());
    }
    this.written.set(connectionId, times);
  }

  async indexedCollectionId(connectionId: string): Promise<string | null> {
    return this.keys.get(connectionId)?.collectionId ?? null;
  }

  async indexIfCurrent(docs: SearchDocument[], collectionId: string): Promise<boolean> {
    const connectionId = docs[0]?.connectionId;
    if (connectionId === undefined) {
      return true;
    }
    const entry = this.keys.get(connectionId);
    if (entry?.collectionId !== collectionId) {
      return false;
    }
    await this.backend.index(docs);
    docs.forEach((doc) => entry.objectIds.add(doc.objectId));
    this.touch(connectionId, docs.map((doc) => doc.objectId));
    return true;
  }

  async documentTimes(connectionId: string): Promise<Map<string, number>> {
    return new Map(this.written.get(connectionId) ?? []);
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
    this.written.set(connectionId, new Map());
    this.touch(connectionId, objectIds);
  }
}
