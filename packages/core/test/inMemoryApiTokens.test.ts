import { createInMemoryAccessControl, describeApiTokenContract, InMemoryApiTokenStore } from "../src/testing";

describeApiTokenContract("in-memory reference", () => ({ users: createInMemoryAccessControl().users, tokens: new InMemoryApiTokenStore() }));
