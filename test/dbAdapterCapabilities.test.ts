import { describe, expect, it } from "vitest";
import { OracleAdapter } from "../src/adapters/oracleAdapter";
import { PostgresAdapter } from "../src/adapters/postgresAdapter";

describe("adapter capabilities", () => {
  it("declares what Oracle introspects and can show", () => {
    expect(new OracleAdapter().capabilities).toEqual({
      objectKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
      sourceKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
    });
  });

  it("declares what PostgreSQL introspects and can show (no packages; trigger source unsupported)", () => {
    expect(new PostgresAdapter().capabilities).toEqual({
      objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
      sourceKinds: ["table", "view", "procedure", "function", "sequence"],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
    });
  });

  it("only declares source kinds that are also object kinds", () => {
    for (const adapter of [new OracleAdapter(), new PostgresAdapter()]) {
      for (const kind of adapter.capabilities.sourceKinds) {
        expect(adapter.capabilities.objectKinds).toContain(kind);
      }
    }
  });
});
