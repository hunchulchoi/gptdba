import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonProfileMetadataStores } from "../src/store/jsonProfileMetadataStores";
import { createProfileMetadataStores } from "../src/store/createProfileMetadataStores";
import { DeferredProfileMetadataStores } from "../src/store/deferredProfileMetadataStores";
import { ProfileMetadataStores } from "../src/store/metadataStore";
import { PostgresProfileMetadataStores } from "../src/store/postgres/postgresProfileMetadataStores";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-factory-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fakePool(options: { failConnect?: boolean } = {}) {
  const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })), release: vi.fn() };
  return {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: vi.fn(async () => {
      if (options.failConnect) {
        throw new Error("connection refused");
      }
      return client;
    }),
    end: vi.fn(async () => undefined),
  };
}

describe("createProfileMetadataStores", () => {
  it("uses JSON storage when no connection string is configured", async () => {
    const createPool = vi.fn();
    const result = await createProfileMetadataStores({ jsonRoot: dir, createPool });

    expect(result.mode).toBe("json");
    expect(result.stores).toBeInstanceOf(JsonProfileMetadataStores);
    expect(createPool).not.toHaveBeenCalled();
    await result.close();
  });

  it("treats a blank connection string as unset", async () => {
    const result = await createProfileMetadataStores({ connectionString: "   ", jsonRoot: dir, createPool: vi.fn() });
    expect(result.mode).toBe("json");
  });

  it("uses PostgreSQL after a successful migration and closes the pool", async () => {
    const pool = fakePool();
    const result = await createProfileMetadataStores({ connectionString: "postgres://x", jsonRoot: dir, createPool: () => pool });

    expect(result.mode).toBe("postgres");
    expect(result.stores).toBeInstanceOf(PostgresProfileMetadataStores);
    expect(pool.connect).toHaveBeenCalled();
    await result.close();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("falls back to JSON with a warning when the connection fails", async () => {
    const pool = fakePool({ failConnect: true });
    const onWarning = vi.fn();
    const result = await createProfileMetadataStores({
      connectionString: "postgres://secret-user:secret-pass@host/db",
      jsonRoot: dir,
      createPool: () => pool,
      onWarning,
    });

    expect(result.mode).toBe("json");
    expect(result.stores).toBeInstanceOf(JsonProfileMetadataStores);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0][0]).toContain("connection refused");
    expect(onWarning.mock.calls[0][0]).not.toContain("secret-pass");
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("falls back to JSON when creating the pool throws", async () => {
    const onWarning = vi.fn();
    const result = await createProfileMetadataStores({
      connectionString: "not a url",
      jsonRoot: dir,
      createPool: () => {
        throw new Error("bad connection string");
      },
      onWarning,
    });
    expect(result.mode).toBe("json");
    expect(onWarning).toHaveBeenCalled();
  });
});

describe("DeferredProfileMetadataStores", () => {
  it("delegates to the store resolved later, preserving per-profile identity", async () => {
    let resolve!: (stores: ProfileMetadataStores) => void;
    const deferred = new DeferredProfileMetadataStores(new Promise<ProfileMetadataStores>((r) => (resolve = r)));
    const pending = deferred.forProfile("A").listSchemaObjects();
    expect(deferred.forProfile("A")).toBe(deferred.forProfile("A"));

    const json = new JsonProfileMetadataStores(dir);
    await json.forProfile("A").saveMetadata({ id: "index:A:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
    resolve(json);

    expect(await pending).toHaveLength(4);
    expect((await deferred.forProfile("A").getLatestRun())?.id).toBe("index:A:1");
    await expect(deferred.forProfile("B").listSchemaObjects()).rejects.toMatchObject({ code: "ENOENT" });
  });
});
