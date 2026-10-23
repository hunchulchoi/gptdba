import { describeAuditStoreContract, InMemoryAuditStore } from "../src/testing";

describeAuditStoreContract("in-memory reference", () => ({ store: new InMemoryAuditStore() }));
