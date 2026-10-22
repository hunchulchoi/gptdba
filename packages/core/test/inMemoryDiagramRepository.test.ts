import { InMemoryDiagramRepository, describeDiagramRepositoryContract } from "../src/testing";

describeDiagramRepositoryContract("InMemory", () => ({ repo: new InMemoryDiagramRepository() }));
