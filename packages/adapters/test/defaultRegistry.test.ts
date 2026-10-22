import { describe, expect, it } from "vitest";
import { createDefaultAdapterRegistry } from "../src";

describe("createDefaultAdapterRegistry", () => {
  it("registers Oracle, PostgreSQL and MariaDB as peers and returns a fresh registry each call", () => {
    const registry = createDefaultAdapterRegistry();

    expect(registry.list().map((adapter) => adapter.id)).toEqual(["oracle", "postgres", "mariadb"]);
    expect(registry.require("oracle").capabilities.objectKinds).toContain("package");
    expect(registry.require("postgres").capabilities.objectKinds).not.toContain("package");
    expect(registry.require("mariadb").capabilities.objectKinds).not.toContain("package");
    expect(createDefaultAdapterRegistry()).not.toBe(registry);
  });

  it("rejects an adapter id that is not registered", () => {
    expect(() => createDefaultAdapterRegistry().require("db2")).toThrowError(expect.objectContaining({ code: "UNKNOWN_ADAPTER" }));
  });
});
