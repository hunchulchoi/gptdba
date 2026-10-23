import { describe, expect, it } from "vitest";
import { OracleAdapter } from "../src/oracleAdapter";
import { MariadbAdapter } from "../src/mariadbAdapter";
import { PostgresAdapter } from "../src/postgresAdapter";

describe("adapter capabilities", () => {
  it("declares what Oracle introspects and can show", () => {
    expect(new OracleAdapter().capabilities).toEqual({
      objectKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
      sourceKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
      dependencies: { catalog: ["view", "procedure", "function", "package", "trigger"], parsed: [] },
      supportedVersions: "18c+ (v$version.banner_full is read; 12c and 11g lack it)",
    });
  });

  it("declares what PostgreSQL introspects and can show (no packages; trigger source unsupported)", () => {
    expect(new PostgresAdapter().capabilities).toEqual({
      objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
      sourceKinds: ["table", "view", "procedure", "function", "sequence"],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
      dependencies: { catalog: ["view", "trigger", "table", "function", "procedure"], parsed: ["function", "procedure"] },
      supportedVersions: "11+ (information_schema.routines reports PROCEDURE from 11; developed against 15)",
    });
  });

  it("declares what MariaDB introspects and can show (sequences from 10.3, trigger source via SHOW CREATE)", () => {
    expect(new MariadbAdapter().capabilities).toEqual({
      objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
      sourceKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
      dependencies: { catalog: ["trigger"], parsed: ["view", "procedure", "function"] },
      supportedVersions: "10.3+ (SEQUENCE objects and SHOW CREATE SEQUENCE need 10.3; older servers collect everything else)",
    });
  });

  it("only declares source kinds that are also object kinds", () => {
    for (const adapter of [new OracleAdapter(), new PostgresAdapter(), new MariadbAdapter()]) {
      for (const kind of adapter.capabilities.sourceKinds) {
        expect(adapter.capabilities.objectKinds).toContain(kind);
      }
    }
  });
});
