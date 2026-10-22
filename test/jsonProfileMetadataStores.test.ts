import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore, MetadataProfileMismatchError } from "../src/store/jsonMetadataStore";
import { JsonProfileMetadataStores } from "../src/store/jsonProfileMetadataStores";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-profiles-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const metadataA = { ...sampleMetadata, objects: sampleMetadata.objects.slice(0, 1) };

describe("JsonProfileMetadataStores", () => {
  it("isolates snapshots per profile", async () => {
    const stores = new JsonProfileMetadataStores(dir);
    await stores.forProfile("A").saveMetadata({ id: "index:A:1", startedAt: "2026-01-01T00:00:00.000Z" }, metadataA);

    expect(await stores.forProfile("B").getLatestRun()).toBeUndefined();
    expect(await stores.forProfile("B").getServerMetadata()).toBeUndefined();
    await expect(stores.forProfile("B").listSchemaObjects()).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stores.forProfile("A").listSchemaObjects()).toHaveLength(1);

    await stores.forProfile("B").saveMetadata({ id: "index:B:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
    expect(await stores.forProfile("B").listSchemaObjects()).toHaveLength(4);
    expect(await stores.forProfile("A").listSchemaObjects()).toHaveLength(1);
    expect(stores.forProfile("A")).toBe(stores.forProfile("A"));
  });

  it("keeps hostile profile ids inside the root directory", async () => {
    const stores = new JsonProfileMetadataStores(join(dir, "root"));
    await stores.forProfile("../x").saveMetadata({ id: "run", startedAt: "t" }, metadataA);
    await stores.forProfile("..").saveMetadata({ id: "run", startedAt: "t" }, metadataA);
    await stores.forProfile("a/b\\c").saveMetadata({ id: "run", startedAt: "t" }, metadataA);

    const root = resolve(dir, "root") + sep;
    for (const id of ["../x", "..", "a/b\\c"]) {
      const file = stores.metadataFilePath(id);
      expect(resolve(file).startsWith(root)).toBe(true);
      const written = await readFile(file, "utf8");
      expect(written).toContain("\"objects\"");
      expect(written).not.toContain("\"tables\"");
    }
    await expect(readFile(join(dir, "x", "metadata.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("migrates a legacy shared snapshot only for the profile that created it", async () => {
    const legacy = {
      run: { id: "index:A:1700000000000", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:00.000Z" },
      metadata: sampleMetadata,
    };
    await writeFile(join(dir, "metadata.json"), JSON.stringify(legacy), "utf8");
    const stores = new JsonProfileMetadataStores(dir);

    expect(await stores.forProfile("B").getLatestRun()).toBeUndefined();
    await expect(stores.forProfile("B").listSchemaObjects()).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stores.forProfile("AB").getLatestRun()).toBeUndefined();

    expect((await stores.forProfile("A").getLatestRun())?.id).toBe("index:A:1700000000000");
    expect(await stores.forProfile("A").listSchemaObjects()).toHaveLength(4);
    const migrated = JSON.parse(await readFile(stores.metadataFilePath("A"), "utf8"));
    expect(migrated.profileId).toBe("A");
    expect(await readFile(join(dir, "metadata.json"), "utf8")).toBe(JSON.stringify(legacy));
  });

  it("does not overwrite an existing profile snapshot with the legacy file", async () => {
    await writeFile(
      join(dir, "metadata.json"),
      JSON.stringify({ run: { id: "index:A:1", startedAt: "t" }, metadata: sampleMetadata }),
      "utf8",
    );
    const stores = new JsonProfileMetadataStores(dir);
    await stores.forProfile("A").saveMetadata({ id: "index:A:2", startedAt: "t" }, metadataA);
    const fresh = new JsonProfileMetadataStores(dir);
    expect((await fresh.forProfile("A").getLatestRun())?.id).toBe("index:A:2");
  });
});

describe("JsonMetadataStore ownership", () => {
  it("records the owner and rejects a file owned by another profile", async () => {
    const owner = new JsonMetadataStore(dir, { profileId: "A" });
    await owner.saveMetadata({ id: "index:A:1", startedAt: "t" }, metadataA);
    expect(JSON.parse(await readFile(join(dir, "metadata.json"), "utf8")).profileId).toBe("A");

    const intruder = new JsonMetadataStore(dir, { profileId: "B" });
    await expect(intruder.listSchemaObjects()).rejects.toBeInstanceOf(MetadataProfileMismatchError);
    await expect(intruder.getLatestRun()).rejects.toBeInstanceOf(MetadataProfileMismatchError);
    await expect(intruder.getServerMetadata()).rejects.toBeInstanceOf(MetadataProfileMismatchError);
  });

  it("stays permissive for stores without an owner", async () => {
    await mkdir(dir, { recursive: true });
    await new JsonMetadataStore(dir, { profileId: "A" }).saveMetadata({ id: "r", startedAt: "t" }, metadataA);
    expect(await new JsonMetadataStore(dir).listSchemaObjects()).toHaveLength(1);
  });

  it("retries the first-load hook after a transient failure", async () => {
    let calls = 0;
    const store = new JsonMetadataStore(dir, {
      profileId: "A",
      beforeFirstLoad: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("transient");
        }
      },
    });
    await store.saveMetadata({ id: "index:A:1", startedAt: "t" }, metadataA);

    await expect(store.listSchemaObjects()).rejects.toThrow("transient");
    expect(await store.listSchemaObjects()).toHaveLength(1);
    expect(await store.listSchemaObjects()).toHaveLength(1);
    expect(calls).toBe(2);
  });
});

describe("atomic snapshot writes", () => {
  it("a fresh save is never overwritten by a concurrent legacy migration and the file always parses", async () => {
    await writeFile(
      join(dir, "metadata.json"),
      JSON.stringify({ run: { id: "index:A:1", startedAt: "t" }, metadata: sampleMetadata }),
      "utf8",
    );
    const stores = new JsonProfileMetadataStores(dir);
    const store = stores.forProfile("A");
    const file = stores.metadataFilePath("A");

    let corrupt = false;
    const poll = (async () => {
      for (let i = 0; i < 200; i += 1) {
        try {
          JSON.parse(await readFile(file, "utf8"));
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") corrupt = true;
        }
      }
    })();
    const read = store.getLatestRun().catch(() => undefined);
    await store.saveMetadata({ id: "index:A:2", startedAt: "t" }, metadataA);
    await Promise.all([read, poll]);

    expect(corrupt).toBe(false);
    const fresh = new JsonProfileMetadataStores(dir);
    expect((await fresh.forProfile("A").getLatestRun())?.id).toBe("index:A:2");
    expect(await fresh.forProfile("A").listSchemaObjects()).toHaveLength(1);
  });
});
