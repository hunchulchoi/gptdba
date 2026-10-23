import { InMemoryGlossaryRepository, describeGlossaryRepositoryContract } from "../src/testing";

describeGlossaryRepositoryContract("InMemory", () => ({ repo: new InMemoryGlossaryRepository() }));
