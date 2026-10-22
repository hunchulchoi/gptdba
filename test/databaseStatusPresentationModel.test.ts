import { describe, expect, it } from "vitest";
import { createDatabaseStatusPresentationModel } from "../src/core/databaseStatusPresentationModel";
import { createFallbackLocalizer } from "../src/core/i18n";

describe("databaseStatusPresentationModel", () => {
  it("builds platform-neutral status bar model when no active profile exists", () => {
    expect(createDatabaseStatusPresentationModel({})).toEqual({
      text: "GPTDBA: No active database",
      tooltip: "No active database profile selected",
    });
  });

  it("builds platform-neutral status bar model for active profile", () => {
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

  it("localizes status bar text with an injected localizer", () => {
    const localizer = createFallbackLocalizer({
      "status.noActiveDatabase.text": "GPTDBA: 활성 데이터베이스 없음",
      "status.noActiveDatabase.tooltip": "활성 데이터베이스 프로필이 선택되지 않았습니다",
      "status.activeDatabase.text": "GPTDBA: {name} · {indexedText}",
      "status.activeDatabase.tooltip": "활성 데이터베이스 프로필: {name}",
      "status.indexedAt": "인덱싱됨 {time}",
      "status.notIndexedYet": "아직 인덱싱되지 않음",
    });

    expect(createDatabaseStatusPresentationModel({}, localizer)).toEqual({
      text: "GPTDBA: 활성 데이터베이스 없음",
      tooltip: "활성 데이터베이스 프로필이 선택되지 않았습니다",
    });
    expect(
      createDatabaseStatusPresentationModel(
        {
          activeProfile: {
            id: "profile-1",
            name: "Primary",
            adapterId: "postgres",
            host: "localhost",
            port: 5432,
            database: "app",
            username: "app",
            active: true,
          },
        },
        localizer,
      ),
    ).toEqual({
      text: "GPTDBA: Primary · 아직 인덱싱되지 않음",
      tooltip: "활성 데이터베이스 프로필: Primary",
    });
  });
});
