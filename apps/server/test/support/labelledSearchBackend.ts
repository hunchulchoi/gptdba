import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { OperationContext, ScopedSearchQuery, SearchBackend, SearchDocument, SearchDocumentRef, SearchPage } from "@gptdba/core";
import { insertConnection } from "./pgTestDb";

/**
 * The core contract kit names connections `A`/`B` and collections `A:c1`; the real table needs uuids and real
 * `collections` rows. This wrapper creates them on first use and maps labels both ways.
 */
export class LabelledSearchBackend implements SearchBackend {
  readonly id: string;
  readonly capabilities: SearchBackend["capabilities"];
  private readonly connections = new Map<string, string>();
  private readonly collections = new Map<string, string>();

  constructor(
    private readonly inner: SearchBackend,
    private readonly pool: Pool,
    private readonly schema: string,
  ) {
    this.id = inner.id;
    this.capabilities = inner.capabilities;
  }

  /** The real uuid behind a contract label (created on first use). */
  async connectionId(label: string): Promise<string> {
    return this.connection(label);
  }

  private async connection(label: string): Promise<string> {
    let id = this.connections.get(label);
    if (!id) {
      id = await insertConnection(this.pool, this.schema, `label-${label}-${randomUUID().slice(0, 6)}`);
      this.connections.set(label, id);
    }
    return id;
  }

  private async collection(connectionLabel: string, label: string): Promise<string> {
    let id = this.collections.get(label);
    if (!id) {
      const cid = await this.connection(connectionLabel);
      const result = await this.pool.query(
        `insert into "${this.schema}".collections (connection_id, status, adapter_id, started_at, finished_at, published_at)
         values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`,
        [cid],
      );
      id = result.rows[0].id as string;
      this.collections.set(label, id);
    }
    return id;
  }

  private labelOf(map: Map<string, string>, uuid: string): string {
    return [...map].find(([, value]) => value === uuid)?.[0] ?? uuid;
  }

  async index(docs: SearchDocument[], ctx?: OperationContext): Promise<void> {
    const mapped: SearchDocument[] = [];
    for (const doc of docs) {
      mapped.push({ ...doc, connectionId: await this.connection(doc.connectionId), collectionId: await this.collection(doc.connectionId, doc.collectionId) });
    }
    return this.inner.index(mapped, ctx);
  }

  async remove(refs: SearchDocumentRef[], ctx?: OperationContext): Promise<void> {
    const mapped: SearchDocumentRef[] = [];
    for (const ref of refs) {
      mapped.push({ ...ref, connectionId: await this.connection(ref.connectionId) });
    }
    return this.inner.remove(mapped, ctx);
  }

  async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
    const ids: string[] = [];
    for (const label of query.scope.connectionIds) {
      ids.push(await this.connection(label));
    }
    const page = await this.inner.search({ ...query, scope: { ...query.scope, connectionIds: ids } }, ctx);
    return {
      ...page,
      hits: page.hits.map((hit) => ({ ...hit, connectionId: this.labelOf(this.connections, hit.connectionId), collectionId: this.labelOf(this.collections, hit.collectionId) })),
    };
  }
}
