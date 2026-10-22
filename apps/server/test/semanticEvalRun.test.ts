import { describe, expect, it } from "vitest";
import { EvalAbort, runWithCleanup } from "../scripts/evalRun";

describe("runWithCleanup", () => {
  const quiet = { error() {} };

  it("runs every cleanup, last registered first, and returns 0 on success", async () => {
    const log: string[] = [];
    const code = await runWithCleanup(async (onCleanup) => {
      onCleanup(async () => void log.push("a"));
      onCleanup(async () => void log.push("b"));
    }, quiet);

    expect(code).toBe(0);
    expect(log).toEqual(["b", "a"]);
  });

  it("runs the cleanups when the work aborts and returns exit code 2 with the message", async () => {
    const log: string[] = [];
    const messages: string[] = [];
    const code = await runWithCleanup(
      async (onCleanup) => {
        onCleanup(async () => void log.push("drop schema"));
        throw new EvalAbort("collection failed");
      },
      { error: (m) => messages.push(m) },
    );

    expect(code).toBe(2);
    expect(log).toEqual(["drop schema"]);
    expect(messages).toEqual(["collection failed"]);
  });

  it("returns 1 for an unexpected error without printing its message, and survives a failing cleanup", async () => {
    const log: string[] = [];
    const messages: string[] = [];
    const code = await runWithCleanup(
      async (onCleanup) => {
        onCleanup(async () => void log.push("second"));
        onCleanup(async () => {
          throw new Error("boom");
        });
        throw new Error("secret detail");
      },
      { error: (m) => messages.push(m) },
    );

    expect(code).toBe(1);
    expect(log).toEqual(["second"]);
    expect(messages.join(" ")).not.toContain("secret detail");
  });
});
