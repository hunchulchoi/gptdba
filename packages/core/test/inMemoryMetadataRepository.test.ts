import { InMemoryMetadataRepository, describeMetadataRepositoryContract } from "../src/testing";

describeMetadataRepositoryContract("InMemory", () => ({ repo: new InMemoryMetadataRepository() }));
