import { describe, expect, it } from "vitest";
import { AdapterRegistry, DatabaseAdapter, assertDataPreviewSupported, assertSourceSupported } from "../src";

const fake = (id: string, overrides: Partial<DatabaseAdapter> = {}): DatabaseAdapter => ({
  id,
  displayName: id,
  connectionForm: { defaultPort: 1, databaseLabel: "db" },
  capabilities: { objectKinds: ["table"], sourceKinds: [], dataPreview: false, foreignKeys: false, indexes: false, dependencies: { catalog: [], parsed: [] } },
  testConnection: async () => ({ ok: true, message: "ok" }),
  getServerInfo: async () => ({ adapterId: id }),
  collect: async () => {
    throw new Error("unused");
  },
  ...overrides,
});

describe("AdapterRegistry", () => {
  it("registers, gets and lists adapters in registration order", () => {
    const registry = new AdapterRegistry().register(fake("b")).register(fake("a"));

    expect(registry.get("a")?.id).toBe("a");
    expect(registry.get("zzz")).toBeUndefined();
    expect(registry.has("b")).toBe(true);
    expect(registry.list().map((adapter) => adapter.id)).toEqual(["b", "a"]);
  });

  it("require throws UnknownAdapterError for a missing id", () => {
    expect(() => new AdapterRegistry().require("mysql")).toThrowError(expect.objectContaining({ code: "UNKNOWN_ADAPTER", adapterId: "mysql" }));
  });

  it("rejects duplicate and empty ids", () => {
    const registry = new AdapterRegistry().register(fake("a"));

    expect(() => registry.register(fake("a"))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(() => registry.register(fake(""))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("capability assertions", () => {
  it("throw UnsupportedCapabilityError for kinds and features an adapter excludes", () => {
    const adapter = fake("a");

    expect(() => assertSourceSupported(adapter, "trigger")).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }));
    expect(() => assertDataPreviewSupported(adapter)).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }));
  });

  it("pass when the capability is declared and implemented", () => {
    const adapter = fake("a", {
      capabilities: { objectKinds: ["table"], sourceKinds: ["table"], dataPreview: true, foreignKeys: false, indexes: false, dependencies: { catalog: [], parsed: [] } },
      getObjectSource: async () => "ddl",
      previewData: async () => ({ columns: [], rows: [], limit: 1, truncated: false }),
    });

    expect(() => assertSourceSupported(adapter, "table")).not.toThrow();
    expect(() => assertDataPreviewSupported(adapter)).not.toThrow();
  });
});
