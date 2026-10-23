import { InMemorySourceEvidenceRepository, describeSourceEvidenceRepositoryContract } from "../src/testing";

describeSourceEvidenceRepositoryContract("InMemory", () => ({ repo: new InMemorySourceEvidenceRepository() }));
