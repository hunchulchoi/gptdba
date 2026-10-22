import { describe, expect, it } from "vitest";
import { runWithIdeProgress, resolveIdeMetadataStorageDirectory } from "../src/platform/ideHost";

describe("ideHost platform ports", () => {
  it("resolves metadata storage without depending on a VS Code context", () => {
    expect(
      resolveIdeMetadataStorageDirectory({
        workspaceFolderPath: "/workspace/app",
        globalStoragePath: "/ide/global/gptdba",
      }),
    ).toBe("/workspace/app/.gptdba");

    expect(
      resolveIdeMetadataStorageDirectory({
        globalStoragePath: "/ide/global/gptdba",
      }),
    ).toBe("/ide/global/gptdba");
  });

  it("runs work through a host-neutral progress port", async () => {
    const calls: unknown[] = [];
    const result = await runWithIdeProgress(
      {
        withProgress(options, task) {
          calls.push(options);
          return task();
        },
      },
      {
        title: "Indexing database metadata...",
      },
      async () => "done",
    );

    expect(result).toBe("done");
    expect(calls).toEqual([{ title: "Indexing database metadata..." }]);
  });
});
