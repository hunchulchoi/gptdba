import { InMemoryNamingExceptionRepository, describeNamingExceptionRepositoryContract } from "../src/testing";

describeNamingExceptionRepositoryContract("InMemory", () => ({ repo: new InMemoryNamingExceptionRepository() }));
