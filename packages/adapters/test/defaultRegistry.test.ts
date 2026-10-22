import { describe, expect, it } from "vitest";
import { createDefaultAdapterRegistry } from "../src";

describe("createDefaultAdapterRegistry", () => {
  it("registers Oracle and PostgreSQL as peers and returns a fresh registry each call", () => {
    const registry = createDefaultAdapterRegistry();

    expect(registry.list().map((adapter) => adapter.id)).toEqual(["oracle", "postgres"]);
    expect(registry.require("oracle").capabilities.objectKinds).toContain("package");
    expect(registry.require("postgres").capabilities.objectKinds).not.toContain("package");
    expect(createDefaultAdapterRegistry()).not.toBe(registry);
  });

  it("rejects an adapter id that is not registered (MariaDB arrives with GPTWEB-21)", () => {
    expect(() => createDefaultAdapterRegistry().require("mariadb")).toThrowError(expect.objectContaining({ code: "UNKNOWN_ADAPTER" }));
  });
});
