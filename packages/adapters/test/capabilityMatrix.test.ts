import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DatabaseAdapter } from "@gptdba/core";
import { createDefaultAdapterRegistry } from "../src";
import { buildCapabilityMatrix, renderCapabilityMatrixDocument } from "../src/capabilityMatrix";

const DOC_PATH = resolve(__dirname, "../../../docs/capability-matrix.md");

describe("connection form hints", () => {
  it("gives every default adapter a default port and a database label", () => {
    const hints = createDefaultAdapterRegistry().list().map((adapter) => [adapter.id, adapter.connectionForm]);
    expect(hints).toEqual([
      ["oracle", { defaultPort: 1521, databaseLabel: "서비스 이름" }],
      ["postgres", { defaultPort: 5432, databaseLabel: "데이터베이스" }],
      ["mariadb", { defaultPort: 3306, databaseLabel: "데이터베이스" }],
    ]);
  });
});

describe("buildCapabilityMatrix", () => {
  it("has one column per registered adapter, in registration order", () => {
    const matrix = buildCapabilityMatrix(createDefaultAdapterRegistry());

    expect(matrix.map((column) => column.adapterId)).toEqual(["oracle", "postgres", "mariadb"]);
    expect(matrix.map((column) => column.displayName)).toEqual(["Oracle", "PostgreSQL", "MariaDB"]);
  });

  it("flattens capabilities into per-kind flags", () => {
    const [oracle, postgres, mariadb] = buildCapabilityMatrix(createDefaultAdapterRegistry());

    expect(oracle.collects.package).toBe(true);
    expect(postgres.collects.package).toBe(false);
    expect(postgres.source.trigger).toBe(false);
    expect(postgres.collects.trigger).toBe(true);
    expect(mariadb.collects.sequence).toBe(true);
    expect(mariadb.source.trigger).toBe(true);
    expect(mariadb).toMatchObject({ dataPreview: true, foreignKeys: true, indexes: true });
  });

  it("reflects any adapter registered, with a placeholder when versions are not declared", () => {
    const fake = {
      id: "fake",
      displayName: "Fake",
      capabilities: { objectKinds: ["table"], sourceKinds: [], dataPreview: false, foreignKeys: false, indexes: false, dependencies: { catalog: [], parsed: [] } },
    } as unknown as DatabaseAdapter;
    const [column] = buildCapabilityMatrix(new AdapterRegistry().register(fake));

    expect(column).toMatchObject({ adapterId: "fake", supportedVersions: "not declared", dataPreview: false });
    expect(column.collects.table).toBe(true);
    expect(column.collects.view).toBe(false);
  });
});

describe("renderCapabilityMatrixDocument", () => {
  const document = renderCapabilityMatrixDocument(createDefaultAdapterRegistry());

  it("renders a markdown table with one column per adapter and one row per capability", () => {
    expect(document).toContain("| Capability | Oracle | PostgreSQL | MariaDB |");
    expect(document).toContain("| Collect: package | yes | no | no |");
    expect(document).toContain("| DDL source: trigger | yes | no | yes |");
    expect(document).toContain("| Data preview | yes | yes | yes |");
  });

  it("states the supported versions as a note, not as enforcement", () => {
    expect(document).toContain("Supported versions");
    expect(document).toContain("not enforced");
  });

  it("matches docs/capability-matrix.md exactly (regenerate with UPDATE_CAPABILITY_MATRIX=1 npm test -w @gptdba/adapters)", () => {
    if (process.env.UPDATE_CAPABILITY_MATRIX === "1") {
      writeFileSync(DOC_PATH, document);
    }

    expect(readFileSync(DOC_PATH, "utf8")).toBe(document);
  });
});
