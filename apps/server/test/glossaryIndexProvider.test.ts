import { describe, expect, it } from "vitest";
import { InMemoryGlossaryRepository } from "@gptdba/core/testing";
import { GlossaryIndexProvider } from "../src/services/glossaryIndexProvider";

describe("GlossaryIndexProvider", () => {
  it("reports an empty glossary as version 0 and rebuilds only when the glossary version moves", async () => {
    const repo = new InMemoryGlossaryRepository();
    let snapshots = 0;
    const original = repo.snapshot.bind(repo);
    repo.snapshot = async () => {
      snapshots += 1;
      return original();
    };
    const provider = new GlossaryIndexProvider(repo);

    const empty = await provider.current();
    expect(empty.version).toBe(0);
    expect(empty.index.empty).toBe(true);

    await repo.createWord({ name: "고객", abbreviation: "CUST" });
    const first = await provider.current();
    expect(first.version).toBe(1);
    expect(first.index.byAbbreviation.has("CUST")).toBe(true);
    const before = snapshots;
    const second = await provider.current();
    expect(second.index).toBe(first.index);
    expect(snapshots).toBe(before);

    await repo.createWord({ name: "번호", abbreviation: "NO" });
    expect((await provider.current()).index).not.toBe(first.index);
  });

  it("coalesces concurrent rebuilds", async () => {
    const repo = new InMemoryGlossaryRepository();
    await repo.createWord({ name: "고객", abbreviation: "CUST" });
    let snapshots = 0;
    const original = repo.snapshot.bind(repo);
    repo.snapshot = async () => {
      snapshots += 1;
      return original();
    };
    const provider = new GlossaryIndexProvider(repo);
    const [a, b, c] = await Promise.all([provider.current(), provider.current(), provider.current()]);
    expect(a.index).toBe(b.index);
    expect(b.index).toBe(c.index);
    expect(snapshots).toBe(1);
  });

  it("an emptied glossary (version above 0, no words) is reported as version 0 and disabled", async () => {
    const repo = new InMemoryGlossaryRepository();
    const word = await repo.createWord({ name: "고객", abbreviation: "CUST" });
    await repo.deleteWord(word.id);
    const provider = new GlossaryIndexProvider(repo);
    const current = await provider.current();
    expect(current.version).toBe(0);
    expect(current.index.empty).toBe(true);
    expect((await provider.current()).version).toBe(0); // from the cache too
  });
});
