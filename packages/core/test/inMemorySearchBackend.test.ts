import { InMemorySearchBackend, describeSearchBackendContract } from "../src/testing";

describeSearchBackendContract("InMemory", () => ({ backend: new InMemorySearchBackend() }));
