import { describe, expect, it } from "vitest";
import { createDatabaseProfileSelectionPresentationModel, createSemanticRelationPresentationModel } from "../src/core/commandInputPresentationModel";

describe("commandInputPresentationModel", () => {
  it("builds a platform-neutral database profile selector model", () => {
    const model = createDatabaseProfileSelectionPresentationModel([
      {
        id: "profile-1",
        name: "Main Postgres",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        active: true,
      },
      {
        id: "profile-2",
        name: "Analytics Postgres",
        adapterId: "postgres",
        host: "analytics.local",
        port: 5432,
        database: "analytics",
        username: "analyst",
        active: false,
      },
    ]);

    expect(model.title).toBe("Select the active database profile");
    expect(model.options).toHaveLength(2);
    expect(model.options[0]).toMatchObject({
      profileId: "profile-1",
      label: "Main Postgres",
      description: "Active",
      detail: "app@localhost:5432/app",
      selected: true,
    });
    expect(model.options[1]).toMatchObject({
      profileId: "profile-2",
      label: "Analytics Postgres",
      description: "analytics.local:5432/analytics",
      selected: false,
    });
    expect(model.emptyStateMessage).toContain("Add Database Profile");
  });

  it("builds a platform-neutral semantic relation form model", () => {
    const model = createSemanticRelationPresentationModel("table:orders");

    expect(model.title).toBe("Add Semantic Relation");
    expect(model.fields.sourceTableId.value).toBe("table:orders");
    expect(model.fields.sourceColumnId.placeholder).toBe("column:orders.customer_id");
    expect(model.fields.targetTableId.placeholder).toBe("table:customers");
    expect(model.fields.targetColumnId.placeholder).toBe("column:customers.id");
    expect(model.fields.label.value).toBe("");
    expect(model.actions.submit).toBe("Save Relation");
  });
});
