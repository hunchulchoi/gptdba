import { InMemoryCollectionJobStore, InMemoryMetadataRepository, describeCollectionJobStoreContract } from "../src/testing";

describeCollectionJobStoreContract("InMemory", () => {
  const repo = new InMemoryMetadataRepository();
  return { store: new InMemoryCollectionJobStore(repo), repo };
});
