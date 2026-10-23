import { randomBytes } from "node:crypto";
import type { UserRepository } from "../../ports/accessControl";
import type { ApiTokenRecord, ApiTokenStore } from "../../ports/apiTokens";
import { ApiTokenService, hashApiToken } from "../../services/apiTokenService";

export interface ApiTokenHarness {
  users: UserRepository;
  tokens: ApiTokenStore;
  cleanup?(): Promise<void>;
}

let counter = 0;
const uniq = (prefix: string): string => `${prefix}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const DAY = 24 * 60 * 60 * 1000;

/** Behaviour every ApiTokenStore must show, driven through ApiTokenService (GPTWEB-26). Uses the host runner's globals. */
export function describeApiTokenContract(name: string, makeHarness: () => Promise<ApiTokenHarness> | ApiTokenHarness, skip = false): void {
  (skip ? describe.skip : describe)(`ApiToken contract: ${name}`, () => {
    let h: ApiTokenHarness;
    const clock = { now: Date.parse("2026-10-22T09:00:00Z") };
    let service: ApiTokenService;
    beforeAll(async () => {
      h = await makeHarness();
      service = new ApiTokenService({ store: h.tokens, users: h.users, now: () => clock.now, maxPerUser: 3 });
    });
    afterAll(async () => {
      await h?.cleanup?.();
    });
    const mkUser = () => h.users.create({ login: uniq("tok"), passwordHash: "$scrypt$stub" });

    it("creates a token: raw secret once, prefix for display, only the hash is stored", async () => {
      const user = await mkUser();
      const { token, secret } = await service.create(user.id, { name: "  laptop  " });
      expect(secret).toMatch(/^gptdba_pat_[A-Za-z0-9_-]{43}$/);
      expect(token.name).toBe("laptop");
      expect(token.prefix).toBe(secret.slice(0, "gptdba_pat_".length + 4));
      expect(token.scopes).toEqual(["read"]);
      expect(Date.parse(token.expiresAt) - Date.parse(token.createdAt)).toBe(90 * DAY);
      const stored = await h.tokens.findByHash(hashApiToken(secret));
      expect(stored?.id).toBe(token.id);
      expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(stored)).not.toContain(secret);
      expect(JSON.stringify(token)).not.toContain(secret);
      expect(JSON.stringify(token)).not.toContain(stored?.tokenHash as string);
    });

    it("rejects bad names and lifetimes", async () => {
      const user = await mkUser();
      for (const input of [{ name: "" }, { name: "   " }, { name: "x".repeat(101) }, { name: 5 }, { name: "a", expiresInDays: 0 }, { name: "a", expiresInDays: 366 }, { name: "a", expiresInDays: 1.5 }, { name: "a", expiresInDays: "9" }]) {
        await expect(service.create(user.id, input as never)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      const long = await service.create(user.id, { name: "a", expiresInDays: 365 });
      expect(Date.parse(long.token.expiresAt) - clock.now).toBe(365 * DAY);
    });

    it("resolves a live token to its user and nothing else", async () => {
      const user = await mkUser();
      const { secret, token } = await service.create(user.id, { name: "t" });
      const resolved = await service.resolve(secret);
      expect(resolved?.user.id).toBe(user.id);
      expect(resolved?.token.id).toBe(token.id);
      expect(await service.resolve(`gptdba_pat_${randomBytes(32).toString("base64url")}`)).toBeNull();
      expect(await service.resolve("gptdba_pat_short")).toBeNull();
      expect(await service.resolve(secret.slice("gptdba_pat_".length))).toBeNull();
      expect(await service.resolve("")).toBeNull();
    });

    it("does not resolve an expired, revoked or disabled-user token", async () => {
      const user = await mkUser();
      const expiring = await service.create(user.id, { name: "e", expiresInDays: 1 });
      const revoked = await service.create(user.id, { name: "r" });
      await service.revoke(user.id, revoked.token.id);
      expect(await service.resolve(revoked.secret)).toBeNull();
      expect(await service.resolve(expiring.secret)).not.toBeNull();
      clock.now += DAY + 1000;
      expect(await service.resolve(expiring.secret)).toBeNull();
      const other = await mkUser();
      const live = await service.create(other.id, { name: "d" });
      expect(await service.resolve(live.secret)).not.toBeNull();
      await h.users.setDisabled(other.id, true);
      expect(await service.resolve(live.secret)).toBeNull();
      await h.users.setDisabled(other.id, false);
      expect(await service.resolve(live.secret)).not.toBeNull();
    });

    it("revokes only the owner's own tokens; others get not found", async () => {
      const alice = await mkUser();
      const bob = await mkUser();
      const { token, secret } = await service.create(alice.id, { name: "a" });
      await expect(service.revoke(bob.id, token.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.revoke(alice.id, "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f")).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.revoke(alice.id, "not-a-uuid")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await service.resolve(secret)).not.toBeNull();
      await service.revoke(alice.id, token.id);
      await service.revoke(alice.id, token.id); // idempotent
      expect(await service.resolve(secret)).toBeNull();
      const listed = await service.list(alice.id);
      expect(listed[0].revokedAt).toBeDefined();
      expect(await service.list(bob.id)).toEqual([]);
    });

    it("limits active tokens per user; revoked and expired ones do not count", async () => {
      const user = await mkUser();
      const a = await service.create(user.id, { name: "1", expiresInDays: 1 });
      await service.create(user.id, { name: "2" });
      await service.create(user.id, { name: "3" });
      await expect(service.create(user.id, { name: "4" })).rejects.toMatchObject({ code: "TOKEN_LIMIT" });
      await service.revoke(user.id, a.token.id);
      const fourth = await service.create(user.id, { name: "4" });
      await expect(service.create(user.id, { name: "5" })).rejects.toMatchObject({ code: "TOKEN_LIMIT" });
      clock.now += 2 * DAY; // none expire (90 days) ...
      await expect(service.create(user.id, { name: "5" })).rejects.toMatchObject({ code: "TOKEN_LIMIT" });
      clock.now += 100 * DAY; // ... until now
      expect((await service.create(user.id, { name: "6" })).secret).toBeTruthy();
      expect(fourth.token.id).toBeTruthy();
      // another user is unaffected
      await service.create((await mkUser()).id, { name: "x" });
    });

    it("limits concurrent creation too (atomic check)", async () => {
      const user = await mkUser();
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => service.create(user.id, { name: `p${i}` })));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.code === "TOKEN_LIMIT")).toBe(true);
    });

    it("writes last_used_at at most once a minute", async () => {
      const user = await mkUser();
      const { secret, token } = await service.create(user.id, { name: "u" });
      const lastUsed = async () => (await service.list(user.id)).find((t) => t.id === token.id)?.lastUsedAt;
      expect(await lastUsed()).toBeUndefined();
      await service.resolve(secret);
      const first = await lastUsed();
      expect(first).toBe(new Date(clock.now).toISOString());
      clock.now += 30_000;
      await service.resolve(secret);
      expect(await lastUsed()).toBe(first);
      clock.now += 31_000;
      await service.resolve(secret);
      expect(await lastUsed()).toBe(new Date(clock.now).toISOString());
    });

    it("lists newest first", async () => {
      const user = await mkUser();
      await service.create(user.id, { name: "old" });
      clock.now += 1000;
      await service.create(user.id, { name: "new" });
      expect((await service.list(user.id)).map((t) => t.name)).toEqual(["new", "old"]);
    });

    it("exposes a stored record only in the shape of the port", async () => {
      const user = await mkUser();
      const { secret } = await service.create(user.id, { name: "s" });
      const stored = (await h.tokens.findByHash(hashApiToken(secret))) as ApiTokenRecord;
      expect(Object.keys(stored).sort()).toEqual(["createdAt", "expiresAt", "id", "lastUsedAt", "name", "prefix", "revokedAt", "scopes", "tokenHash", "userId"]);
    });
  });
}
