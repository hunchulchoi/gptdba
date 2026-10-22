import { FakeEmbeddingProvider, InMemoryVectorSearchBackend, describeVectorSearchBackendContract } from "../src/testing";

describeVectorSearchBackendContract("InMemory vector", () => {
  const provider = new FakeEmbeddingProvider({ id: "fake", model: "active", dimension: 64, concepts: { 매출: "sales", revenue: "sales", sales: "sales" } });
  const backend = new InMemoryVectorSearchBackend(provider, { minSimilarity: 0.3 });
  return {
    backend,
    provider,
    indexDocs: (docs) => backend.index(docs),
    removeDocs: (refs) => backend.remove(refs),
    sync: () => backend.sync(),
    seedOtherModel: (docs, vectorFor) => backend.seedVectors("other:model@64", docs, vectorFor),
  };
});
