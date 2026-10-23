import { InMemoryEnvComparisonRepository, describeEnvComparisonRepositoryContract } from "../src/testing";

describeEnvComparisonRepositoryContract("InMemory", () => ({ repo: new InMemoryEnvComparisonRepository() }));
