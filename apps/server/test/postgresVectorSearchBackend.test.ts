import { describe, expect, it } from "vitest";
import { SearchDocument } from "@gptdba/core";
import { describeVectorSearchBackendContract } from "@gptdba/core/testing";
import { LabelledSearchBackend } from "./support/labelledSearchBackend";
import { hasTestDatabase } from "./support/pgTestDb";
import { SemanticKit, makeSemanticKit } from "./support/semanticKit";

describeVectorSearchBackendContract(
  "PostgreSQL vector",
  async () => {
    const k = await makeSemanticKit();
    await k.worker.activate();
    // Index and remove through the lexical backend (it owns search_documents); search through the vector backend.
    const composite = { id: k.vector.id, capabilities: k.vector.capabilities, index: (docs: SearchDocument[]) => k.lexical.index(docs), remove: (refs: Parameters<typeof k.lexical.remove>[0]) => k.lexical.remove(refs), search: (...args: Parameters<typeof k.vector.search>) => k.vector.search(...args) };
    const labelled = new LabelledSearchBackend(composite, k.pool, k.schemaName);
    const enableAll = async (docs: SearchDocument[]) => {
      for (const label of new Set(docs.map((d) => d.connectionId))) {
        await k.setEnabled(await labelled.connectionId(label), true);
      }
    };
    return {
      backend: labelled,
      provider: k.provider,
      indexDocs: async (docs) => {
        await labelled.index(docs);
        await enableAll(docs);
      },
      removeDocs: (refs) => labelled.remove(refs),
      sync: () => k.worker.sweep(),
      seedOtherModel: async (docs, vectorFor) => {
        await k.pool.query(
          `insert into "${k.schemaName}".embedding_models (id, provider, model_name, model_version, dimension, distance) values ('other:model@64','other','model','d64',64,'cosine') on conflict do nothing`,
        );
        for (const d of docs) {
          const connectionId = await labelled.connectionId(d.connectionId);
          await k.pool.query(
            `insert into "${k.schemaName}".embeddings (connection_id, object_key, model_id, dimension, content_hash, status, embedding)
             select d.connection_id, d.object_key, 'other:model@64', 64, d.content_hash, 'ready', $3::vector
               from "${k.schemaName}".search_documents d where d.connection_id = $1 and d.object_key = $2`,
            [connectionId, d.objectId, `[${vectorFor(d).join(",")}]`],
          );
        }
      },
      cleanup: async () => {
        await k.worker.deactivate();
        await k.drop();
      },
    };
  },
  !hasTestDatabase,
);

describe.skipIf(!hasTestDatabase)("PostgreSQL vector search backend", () => {
  async function setup() {
    const k = await makeSemanticKit();
    const a = await k.connection("a");
    const b = await k.connection("b");
    await k.lexical.index([k.doc(a, "monthly_summary", "sales revenue by month"), k.doc(a, "users", "login accounts"), k.doc(b, "sales_secret", "sales revenue")]);
    return { k, a, b };
  }
  const query = (ids: string[], text = "sales") => ({ text, modes: ["semantic" as const], scope: { connectionIds: ids }, limit: 10 });

  it("embeds the query and finds nothing for connections that never opted in", async () => {
    const { k, a } = await setup();
    k.worker.trigger(a.id);
    await k.worker.activate();
    await k.worker.sweep(); // not enabled: nothing is embedded

    const page = await k.vector.search(query([a.id]));

    expect(page.hits).toEqual([]);
    expect(k.provider.calls).toEqual([]); // not even the query text left the server
    await k.worker.deactivate();
    await k.drop();
  });

  it("only searches opted-in connections of the scope and sends the query once for them", async () => {
    const { k, a, b } = await setup();
    await k.setEnabled(a.id, true);
    await k.worker.activate();
    await k.worker.sweep();
    k.provider.calls.length = 0;

    const page = await k.vector.search(query([a.id, b.id]));

    expect(page.hits.map((hit) => hit.objectId)).toEqual(["table:monthly_summary"]);
    expect(k.provider.calls).toEqual([["sales"]]);
    await k.worker.deactivate();
    await k.drop();
  });

  it("stops answering the moment the connection is disabled or archived, even before its vectors are deleted", async () => {
    const { k, a } = await setup();
    await k.setEnabled(a.id, true);
    await k.worker.activate();
    await k.worker.sweep();
    expect((await k.vector.search(query([a.id]))).hits).toHaveLength(1);

    await k.setEnabled(a.id, false);
    expect((await k.vector.search(query([a.id]))).hits).toEqual([]);

    await k.setEnabled(a.id, true);
    await k.pool.query(`update "${k.schemaName}".connections set archived_at = now() where id = $1`, [a.id]);
    expect((await k.vector.search(query([a.id]))).hits).toEqual([]);
    await k.worker.deactivate();
    await k.drop();
  });

  it("caches the embedding of a repeated query text but not failures", async () => {
    const { k, a } = await setup();
    await k.setEnabled(a.id, true);
    await k.worker.activate();
    await k.worker.sweep();
    k.provider.calls.length = 0;

    await k.vector.search(query([a.id], "sales"));
    await k.vector.search(query([a.id], "  sales "));
    expect(k.provider.calls).toHaveLength(1);

    k.provider.failure = new Error("down");
    await expect(k.vector.search(query([a.id], "revenue"))).rejects.toThrow("down");
    k.provider.failure = undefined;
    expect((await k.vector.search(query([a.id], "revenue"))).hits).toHaveLength(1);
    await k.worker.deactivate();
    await k.drop();
  });

  it("applies the similarity floor", async () => {
    const { k, a } = await setup();
    await k.setEnabled(a.id, true);
    await k.worker.activate();
    await k.worker.sweep();
    const strict = new (k.vector.constructor as new (...args: unknown[]) => typeof k.vector)(k.pool, k.provider, { schema: k.schemaName, minSimilarity: 0.99 });

    expect((await strict.search(query([a.id]))).hits).toEqual([]);
    expect((await k.vector.search(query([a.id]))).hits).toHaveLength(1);
    await k.worker.deactivate();
    await k.drop();
  });

  it("is unaffected by vectors of another model with a different dimension", async () => {
    const { k, a } = await setup();
    await k.setEnabled(a.id, true);
    await k.worker.activate();
    await k.worker.sweep();
    await k.pool.query(`insert into "${k.schemaName}".embedding_models (id, provider, model_name, model_version, dimension, distance) values ('x:y@3','x','y','d3',3,'cosine')`);
    await k.pool.query(
      `insert into "${k.schemaName}".embeddings (connection_id, object_key, model_id, dimension, content_hash, status, embedding)
       select connection_id, object_key, 'x:y@3', 3, content_hash, 'ready', '[1,0,0]'::vector from "${k.schemaName}".search_documents where connection_id = $1`,
      [a.id],
    );

    expect((await k.vector.search(query([a.id]))).hits.map((hit) => hit.objectId)).toEqual(["table:monthly_summary"]);
    await k.worker.deactivate();
    await k.drop();
  });
});
