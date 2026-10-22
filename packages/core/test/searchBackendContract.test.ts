import { InMemorySearchBackend, describeSearchBackendContract } from "../src/testing";

/** A backend that only declares `partial` must pass the contract without exact-mode queries or exact tests. */
class PartialOnlyBackend extends InMemorySearchBackend {
  override readonly capabilities = { modes: ["partial" as const] };
}

describeSearchBackendContract("InMemory partial-only", () => ({ backend: new PartialOnlyBackend("partial-only") }));
