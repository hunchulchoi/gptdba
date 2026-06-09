import { describe, expect, it } from "vitest";
import { createDatabaseStatusPresentationModel } from "../src/core/databaseStatusPresentationModel";

describe("databaseStatusPresentationModel", () => {
  it("builds a platform-neutral status bar model when no active profile exists", () => {
    expect(createDatabaseStatusPresentationModel({})).toEqual({
      text: "GPTDBA: No active database",
      tooltip: "No active database profile selected",
    });
  });

  it("builds a platform-neutral status bar model for the active profile", () => {
    expect(
      createDatabaseStatusPresentationModel({
        activeProfile: {
          id: "profile-1",
          name: "Primary",
          adapterId: "postgres",
          host: "localhost",
          port: 5432,
          database: "app",
          username: "app",
          active: true,
          lastIndexedAt: "2026-05-30T12:34:56.000Z",
        },
        latestRun: {
          id: "run-1",
          startedAt: "2026-05-30T12:00:00.000Z",
          completedAt: "2026-05-30T12:01:30.000Z",
        },
      }),
    ).toEqual({
      text: "GPTDBA: Primary · Indexed 2026-05-30 12:34:56",
      tooltip: "Active database profile: Primary",
    });
  });
});
