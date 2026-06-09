import { describe, expect, it } from "vitest";
import { createDatabaseProfilesPresentationModel } from "../src/core/databaseProfilesPresentationModel";

describe("databaseProfilesPresentationModel", () => {
  it("builds a platform-neutral profile list model", () => {
    const model = createDatabaseProfilesPresentationModel([
      {
        id: "profile-1",
        name: "Main Postgres",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        active: true,
        lastIndexedAt: "2026-05-30T12:34:56.000Z",
        indexExclusions: { tableIds: ["table:audit_log"], patterns: ["^public\\.tmp_"] },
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
        indexExclusions: { tableIds: [], patterns: [] },
      },
    ]);

    expect(model.items).toHaveLength(2);
    expect(model.items[0]).toMatchObject({
      profileId: "profile-1",
      label: "Main Postgres",
      active: true,
      connectionText: "app@localhost:5432/app",
      description: "Active · Indexed 2026-05-30 12:34:56",
    });
    expect(model.items[1]).toMatchObject({
      profileId: "profile-2",
      label: "Analytics Postgres",
      active: false,
      connectionText: "analyst@analytics.local:5432/analytics",
      description: "Set active · Never indexed",
    });
  });

  it("builds an empty-state model when there are no profiles", () => {
    const model = createDatabaseProfilesPresentationModel([]);

    expect(model.items).toHaveLength(0);
    expect(model.isEmpty).toBe(true);
  });
});
