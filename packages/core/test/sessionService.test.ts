import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { InMemorySessionStore, InMemoryUserRepository } from "../src/testing";
import { SessionService, hashSessionToken } from "../src/services/sessionService";

const MIN = 60_000;
let clock = 0;
const now = () => clock;

async function setup(options: { idleTimeoutMs?: number; absoluteTimeoutMs?: number; touchIntervalMs?: number } = {}) {
  const users = new InMemoryUserRepository();
  const store = new InMemorySessionStore();
  const service = new SessionService({ store, users, now, idleTimeoutMs: 30 * MIN, absoluteTimeoutMs: 8 * 60 * MIN, touchIntervalMs: 5 * MIN, ...options });
  const user = await users.create({ login: "alice", passwordHash: "$scrypt$x" });
  return { users, store, service, user };
}

beforeEach(() => {
  clock = Date.parse("2026-10-22T09:00:00Z");
});

describe("SessionService", () => {
  it("issues a 32-byte url-safe token and stores only its SHA-256", async () => {
    const { service, store, user } = await setup();
    const issued = await service.issue(user.id, { ip: "10.0.0.1", userAgent: "ua" });
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(issued.token, "base64url")).toHaveLength(32);
    expect(await store.find(issued.token)).toBeNull();
    const stored = await store.find(createHash("sha256").update(issued.token).digest("hex"));
    expect(stored?.userId).toBe(user.id);
    expect(hashSessionToken(issued.token)).toBe(stored?.tokenHash);
    expect(JSON.stringify([...store.dump()])).not.toContain(issued.token);
    expect(Date.parse(issued.expiresAt) - clock).toBe(8 * 60 * MIN);
  });

  it("resolves a valid token to the user and ignores malformed or unknown tokens", async () => {
    const { service, user } = await setup();
    const { token } = await service.issue(user.id);
    const resolved = await service.resolve(token);
    expect(resolved?.user).toMatchObject({ id: user.id, login: "alice" });
    expect(resolved?.user).not.toHaveProperty("passwordHash");
    expect(await service.resolve("nope")).toBeNull();
    expect(await service.resolve("A".repeat(43))).toBeNull();
    expect(await service.resolve("")).toBeNull();
  });

  it("expires after the idle timeout, but activity keeps it alive", async () => {
    const { service, user } = await setup();
    const { token } = await service.issue(user.id);
    clock += 20 * MIN;
    expect(await service.resolve(token)).not.toBeNull();
    clock += 20 * MIN; // 40 min since issue, 20 since last use (touch happened at +20)
    expect(await service.resolve(token)).not.toBeNull();
    clock += 31 * MIN;
    expect(await service.resolve(token)).toBeNull();
  });

  it("enforces the absolute expiry even for an active session", async () => {
    const { service, user } = await setup({ idleTimeoutMs: 60 * MIN, absoluteTimeoutMs: 120 * MIN });
    const { token } = await service.issue(user.id);
    for (let i = 0; i < 5; i++) {
      clock += 20 * MIN;
      expect(await service.resolve(token)).not.toBeNull();
    }
    clock += 20 * MIN; // 120 min
    expect(await service.resolve(token)).toBeNull();
  });

  it("throttles last_seen_at writes", async () => {
    const { service, store, user } = await setup();
    const { token } = await service.issue(user.id);
    await service.resolve(token);
    clock += 1 * MIN;
    await service.resolve(token);
    expect(store.touchCount).toBe(0);
    clock += 5 * MIN;
    await service.resolve(token);
    expect(store.touchCount).toBe(1);
  });

  it("logout revokes; revokeAllForUser kills every session", async () => {
    const { service, user } = await setup();
    const a = await service.issue(user.id);
    const b = await service.issue(user.id);
    await service.revoke(a.token);
    expect(await service.resolve(a.token)).toBeNull();
    expect(await service.resolve(b.token)).not.toBeNull();
    await service.revokeAllForUser(user.id);
    expect(await service.resolve(b.token)).toBeNull();
  });

  it("stops working for a disabled user", async () => {
    const { service, users, user } = await setup();
    const { token } = await service.issue(user.id);
    await users.setDisabled(user.id, true);
    expect(await service.resolve(token)).toBeNull();
  });

  describe("auth method (GPTWEB-38)", () => {
    it("issues password sessions by default and passkey sessions on request; resolve reports the method", async () => {
      const { service, user } = await setup();
      const pw = await service.issue(user.id);
      const pk = await service.issue(user.id, { authMethod: "passkey" });
      expect((await service.resolve(pw.token))?.session.authMethod).toBe("password");
      expect((await service.resolve(pk.token))?.session.authMethod).toBe("passkey");
    });

    it("promotes a session and revokes the user's other password sessions", async () => {
      const { service, user } = await setup();
      const mine = await service.issue(user.id);
      const stray = await service.issue(user.id);
      expect(await service.promoteToPasskey(mine.token, user.id)).toBe(true);
      expect((await service.resolve(mine.token))?.session.authMethod).toBe("passkey");
      expect(await service.resolve(stray.token)).toBeNull();
      expect(await service.promoteToPasskey("not-a-token", user.id)).toBe(false);
    });
  });
});
