import { describeAccessControlContract, createInMemoryAccessControl } from "../src/testing";

describeAccessControlContract("in-memory reference", () => createInMemoryAccessControl());
