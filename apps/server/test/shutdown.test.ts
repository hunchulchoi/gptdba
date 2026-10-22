import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installShutdown } from "../src/shutdown";

function setup(close: () => Promise<void>, deadlineMs = 50) {
  const proc = new EventEmitter();
  const exit = vi.fn();
  const closeFn = vi.fn(close);
  installShutdown({ close: closeFn }, { proc, exit, deadlineMs });
  return { proc, exit, closeFn };
}

describe("installShutdown", () => {
  it("closes the app and exits 0 on SIGTERM", async () => {
    const { proc, exit, closeFn } = setup(async () => undefined);
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(closeFn).toHaveBeenCalledTimes(1);
  });

  it("handles repeated signals only once", async () => {
    const { proc, exit, closeFn } = setup(async () => undefined);
    proc.emit("SIGINT");
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(closeFn).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits 1 when close does not finish before the deadline", async () => {
    const { proc, exit } = setup(() => new Promise<void>(() => undefined));
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });

  it("exits 1 when close fails", async () => {
    const { proc, exit } = setup(async () => {
      throw new Error("boom");
    });
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});
