import { describe, expect, it } from "vitest";
import { formatDatabaseStatusLabel } from "../src/services/databaseStatusBar";

describe("formatDatabaseStatusLabel", () => {
  it("shows a helpful label when no active profile exists", () => {
    expect(formatDatabaseStatusLabel({})).toBe("GPTDBA: No active database");
  });

  it("includes the active profile name and latest indexing time", () => {
    expect(
      formatDatabaseStatusLabel({
        activeProfile: {
          id: "profile-1",
          name: "Primary",
          adapterId: "postgres",
          host: "localhost",
          port: 5432,
          database: "app",
          username: "app",
          active: true,
          lastIndexedAt: "2026-05-30T12:01:30.000Z",
        },
        latestRun: {
          id: "run-1",
          startedAt: "2026-05-30T12:00:00.000Z",
          completedAt: "2026-05-30T12:01:30.000Z",
        },
      }),
    ).toBe("GPTDBA: Primary · Indexed 2026-05-30 12:01:30");
  });

  it("falls back to the active profile last indexed time", () => {
    expect(
      formatDatabaseStatusLabel({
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
      }),
    ).toBe("GPTDBA: Primary · Indexed 2026-05-30 12:34:56");
  });
});
