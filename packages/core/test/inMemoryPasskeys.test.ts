import { createInMemoryAccessControl, describePasskeyContract, InMemoryPasskeyStore, InMemoryWebAuthnChallengeStore } from "../src/testing";

describePasskeyContract("in-memory reference", () => {
  const access = createInMemoryAccessControl();
  const passkeys = new InMemoryPasskeyStore();
  access.sessions.bindPasskeys(passkeys);
  return { users: access.users, sessions: access.sessions, passkeys, challenges: new InMemoryWebAuthnChallengeStore() };
});
