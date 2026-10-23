import type { NamingExceptionRepository } from "../../ports/namingExceptionRepository";

export interface NamingExceptionRepositoryHarness {
  repo: NamingExceptionRepository;
  /** Maps a label to a connection id (PostgreSQL creates real rows). */
  connectionId?(label: string): Promise<string> | string;
  /** Maps a label to a user id (PostgreSQL creates real users rows). */
  userId?(label: string): Promise<string> | string;
  cleanup?(): Promise<void>;
}

/** Behaviour every NamingExceptionRepository must show (GPTWEB-28 §4). Uses test-runner globals. */
export function describeNamingExceptionRepositoryContract(name: string, makeRepo: () => Promise<NamingExceptionRepositoryHarness> | NamingExceptionRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`NamingExceptionRepository contract: ${name}`, () => {
    let harness: NamingExceptionRepositoryHarness;
    let repo: NamingExceptionRepository;
    const ids = new Map<string, string>();
    const c = (label: string): string => ids.get(label) as string;
    let alice = "";
    let bob = "";

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of ["a", "b", "list", "upsert", "revoke", "atomic"]) {
        ids.set(label, (await harness.connectionId?.(label)) ?? label);
      }
      alice = (await harness.userId?.("alice")) ?? "alice";
      bob = (await harness.userId?.("bob")) ?? "bob";
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    it("approves with reason, approver and time, and lists ordered by column then rule", async () => {
      const stored = await repo.approve(
        c("list"),
        [
          { columnId: "column:app.t.b", rule: "UNKNOWN_WORD", reason: "  레거시  " },
          { columnId: "column:app.t.a", rule: "UNREGISTERED_TERM", reason: "외부 시스템 규격" },
          { columnId: "column:app.t.a", rule: "DOMAIN_MISMATCH", reason: "마이그레이션 예정" },
        ],
        alice,
      );
      expect(stored).toHaveLength(3);
      const listed = await repo.list(c("list"));
      expect(listed.map((e) => [e.columnId, e.rule])).toEqual([
        ["column:app.t.a", "DOMAIN_MISMATCH"],
        ["column:app.t.a", "UNREGISTERED_TERM"],
        ["column:app.t.b", "UNKNOWN_WORD"],
      ]);
      expect(listed[2]).toMatchObject({ connectionId: c("list"), reason: "레거시", approvedBy: alice });
      expect(Number.isNaN(Date.parse(listed[2].approvedAt))).toBe(false);
    });

    it("approving again replaces reason, approver and time", async () => {
      await repo.approve(c("upsert"), [{ columnId: "col", rule: "UNKNOWN_WORD", reason: "first" }], alice);
      const [first] = await repo.list(c("upsert"));
      await repo.approve(c("upsert"), [{ columnId: "col", rule: "UNKNOWN_WORD", reason: "second" }], bob);
      const all = await repo.list(c("upsert"));
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ reason: "second", approvedBy: bob });
      expect(all[0].approvedAt >= first.approvedAt).toBe(true);
    });

    it("keeps connections apart", async () => {
      await repo.approve(c("a"), [{ columnId: "same", rule: "UNKNOWN_WORD", reason: "a" }], alice);
      expect(await repo.list(c("b"))).toEqual([]);
    });

    it("revokes one rule of a column and reports whether there was one", async () => {
      await repo.approve(c("revoke"), [{ columnId: "col", rule: "UNKNOWN_WORD", reason: "x" }, { columnId: "col", rule: "DOMAIN_MISMATCH", reason: "y" }], alice);
      expect(await repo.revoke(c("revoke"), "col", "UNKNOWN_WORD")).toBe(true);
      expect(await repo.revoke(c("revoke"), "col", "UNKNOWN_WORD")).toBe(false);
      expect((await repo.list(c("revoke"))).map((e) => e.rule)).toEqual(["DOMAIN_MISMATCH"]);
    });

    it("rejects an empty or long reason, an unknown rule and an empty column id, storing nothing", async () => {
      const bad = [
        { columnId: "col", rule: "UNKNOWN_WORD" as const, reason: "   " },
        { columnId: "col", rule: "UNKNOWN_WORD" as const, reason: "가".repeat(501) },
        { columnId: "col", rule: "NOPE" as never, reason: "x" },
        { columnId: "", rule: "UNKNOWN_WORD" as const, reason: "x" },
      ];
      for (const item of bad) {
        await expect(repo.approve(c("atomic"), [{ columnId: "ok", rule: "UNKNOWN_WORD", reason: "ok" }, item], alice)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      expect(await repo.list(c("atomic"))).toEqual([]);
      await repo.approve(c("atomic"), [{ columnId: "ok", rule: "UNKNOWN_WORD", reason: "가".repeat(500) }], alice);
      expect(await repo.list(c("atomic"))).toHaveLength(1);
    });
  });
}
