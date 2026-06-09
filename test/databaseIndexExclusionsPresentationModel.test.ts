import { describe, expect, it } from "vitest";
import { createDatabaseIndexExclusionsPresentationModel } from "../src/core/databaseIndexExclusionsPresentationModel";

describe("databaseIndexExclusionsPresentationModel", () => {
  it("builds a platform-neutral index exclusion model", () => {
    const model = createDatabaseIndexExclusionsPresentationModel(
      [
        { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
        { id: "table:audit_log", schemaId: "schema:public", name: "audit_log", kind: "table", searchText: "audit" },
      ],
      {
        tableIds: ["table:audit_log"],
        patterns: ["^public\\.tmp_"],
      },
    );

    expect(model.title).toBe("Configure Index Exclusions");
    expect(model.tableOptions).toHaveLength(2);
    expect(model.tableOptions[0]).toMatchObject({
      tableId: "table:orders",
      label: "orders",
      description: "table:orders",
      selected: false,
    });
    expect(model.tableOptions[1]).toMatchObject({
      tableId: "table:audit_log",
      selected: true,
    });
    expect(model.patternText).toBe("^public\\.tmp_");
  });

  it("builds an empty model when there are no tables", () => {
    const model = createDatabaseIndexExclusionsPresentationModel([], { tableIds: [], patterns: [] });

    expect(model.tableOptions).toHaveLength(0);
    expect(model.isMissingTables).toBe(true);
  });
});
