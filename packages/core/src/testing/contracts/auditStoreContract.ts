import type { AuditEventInput, AuditStore } from "../../ports/auditLog";

export interface AuditStoreHarness {
  store: AuditStore;
  cleanup?(): Promise<void>;
}

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const base = Date.parse("2026-10-22T09:00:00Z");
const at = (minutes: number): string => new Date(base + minutes * 60_000).toISOString();

function event(over: Partial<AuditEventInput> & { minute?: number } = {}): AuditEventInput {
  const { minute = 0, ...rest } = over;
  return {
    at: at(minute),
    action: "object.view",
    category: "read",
    outcome: "success",
    actor: { userId: U1, login: "alice", authMethod: "password" },
    method: "GET",
    route: "/api/v1/connections/:cid/objects/:oid",
    status: 200,
    ...rest,
  };
}

/** Behaviour every AuditStore must show (GPTWEB-31). Each test uses a fresh harness. Uses the host runner's globals. */
export function describeAuditStoreContract(name: string, makeHarness: () => Promise<AuditStoreHarness> | AuditStoreHarness, skip = false): void {
  (skip ? describe.skip : describe)(`AuditStore contract: ${name}`, () => {
    let h: AuditStoreHarness;
    beforeEach(async () => {
      h = await makeHarness();
    });
    afterEach(async () => {
      await h?.cleanup?.();
    });

    it("stores events and lists them newest first with ids as strings and every field round-tripping", async () => {
      await h.store.append([
        event({ minute: 0, action: "auth.login", category: "auth", route: "/api/v1/auth/login", method: "POST", status: 200 }),
        event({
          minute: 1,
          connectionId: C1,
          target: "table:public.orders",
          ip: "10.1.2.3",
          userAgent: "ua/1",
          actor: { userId: U2, login: "bob", authMethod: "token", tokenPrefix: "gptdba_pat_abcd" },
          details: { fields: ["comment", "tags"], queryLength: 7, format: "xlsx", hard: false },
        }),
      ]);
      const page = await h.store.list({ limit: 10 });
      expect(page.nextCursor).toBeUndefined();
      expect(page.events.map((e) => e.action)).toEqual(["object.view", "auth.login"]);
      const [newest, oldest] = page.events;
      expect(newest.id).toMatch(/^[0-9]+$/);
      expect(BigInt(newest.id)).toBeGreaterThan(BigInt(oldest.id));
      expect(newest).toEqual({
        id: newest.id,
        at: at(1),
        action: "object.view",
        category: "read",
        outcome: "success",
        actor: { userId: U2, login: "bob", authMethod: "token", tokenPrefix: "gptdba_pat_abcd" },
        connectionId: C1,
        target: "table:public.orders",
        method: "GET",
        route: "/api/v1/connections/:cid/objects/:oid",
        status: 200,
        ip: "10.1.2.3",
        userAgent: "ua/1",
        details: { fields: ["comment", "tags"], queryLength: 7, format: "xlsx", hard: false },
      });
      // Optional fields stay absent (not null) when they were not recorded.
      expect(oldest.connectionId).toBeUndefined();
      expect(oldest.details).toBeUndefined();
      expect(oldest.actor).toEqual({ userId: U1, login: "alice", authMethod: "password" });
    });

    it("keeps events of deleted users and connections: ids are plain values, not references", async () => {
      await h.store.append([event({ actor: { userId: "99999999-9999-4999-8999-999999999999", login: "ghost", authMethod: "passkey" }, connectionId: "88888888-8888-4888-8888-888888888888" })]);
      expect((await h.store.list({ limit: 5 })).events).toHaveLength(1);
    });

    it("pages by keyset: limit, nextCursor, no overlap, no gaps", async () => {
      await h.store.append(Array.from({ length: 7 }, (_, i) => event({ minute: i, target: `t${i}` })));
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await h.store.list({ limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(...page.events.map((e) => e.target as string));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor);
      expect(seen).toEqual(["t6", "t5", "t4", "t3", "t2", "t1", "t0"]);
      expect(pages).toBe(3);
      // exactly one full page: no cursor
      expect((await h.store.list({ limit: 7 })).nextCursor).toBeUndefined();
    });

    it("filters by user id, login, connection, category, action, outcome and time range (combinable)", async () => {
      await h.store.append([
        event({ minute: 0, action: "auth.login_failed", category: "auth", outcome: "denied", status: 401, actor: { userId: null, login: "mallory", authMethod: "password" } }),
        event({ minute: 1, connectionId: C1, target: "a" }),
        event({ minute: 2, connectionId: C2, target: "b", actor: { userId: U2, login: "bob", authMethod: "password" } }),
        event({ minute: 3, connectionId: C2, target: "c", action: "overlay.object.update", category: "write", method: "PUT", outcome: "failure", status: 409 }),
      ]);
      const targets = async (query: Record<string, unknown>) => (await h.store.list({ limit: 50, ...query })).events.map((e) => e.target ?? e.action);
      expect(await targets({ user: U2 })).toEqual(["b"]);
      expect(await targets({ user: "BOB" })).toEqual(["b"]);
      expect(await targets({ user: "mallory" })).toEqual(["auth.login_failed"]);
      expect(await targets({ connectionId: C2 })).toEqual(["c", "b"]);
      expect(await targets({ category: "write" })).toEqual(["c"]);
      expect(await targets({ action: "auth.login_failed" })).toEqual(["auth.login_failed"]);
      expect(await targets({ outcome: "failure" })).toEqual(["c"]);
      expect(await targets({ from: at(1), to: at(3) })).toEqual(["b", "a"]);
      expect(await targets({ connectionId: C2, user: "alice" })).toEqual(["c"]);
    });

    it("purges events older than the cutoff in batches and never anything newer", async () => {
      await h.store.append(Array.from({ length: 5 }, (_, i) => event({ minute: i, target: `t${i}` })));
      expect(await h.store.purgeBefore(at(3), 2)).toBe(2);
      expect(await h.store.purgeBefore(at(3), 2)).toBe(1);
      expect(await h.store.purgeBefore(at(3), 2)).toBe(0);
      expect((await h.store.list({ limit: 10 })).events.map((e) => e.target)).toEqual(["t4", "t3"]);
    });
  });
}
