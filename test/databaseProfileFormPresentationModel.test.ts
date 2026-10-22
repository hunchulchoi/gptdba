import { describe, expect, it } from "vitest";
import { createDatabaseProfileFormPresentationModel } from "../src/core/databaseProfileFormPresentationModel";
import { createFallbackLocalizer } from "../src/core/i18n";

describe("databaseProfileFormPresentationModel", () => {
  it("builds grouped, theme-aware profile form model", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "Production",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "app",
      username: "app",
      password: "secret",
      themeAccent: "rose",
      themeIcon: "rocket",
    });

    expect(model.title).toBe("New Connection");
    expect(model.subtitle).toBe("Save a reusable database connection profile for GPTDBA.");
    expect(model.theme.badgeLabel).toBe("PostgreSQL");
    expect(model.theme.accent).toBe("rose");
    expect(model.theme.icon).toBe("elephant");
    expect(model.sections.primaryTitle).toBe("Connection details");
    expect("advancedTitle" in model.sections).toBe(false);
    expect(model.fields.name.label).toBe("Connection name");
    expect(model.fields.adapterId.label).toBe("Database type");
    expect(model.fields.adapterId.value).toBe("postgres");
    expect(model.fields.adapterId.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "postgres", label: "PostgreSQL", disabled: false }),
        expect.objectContaining({ value: "oracle", label: "Oracle", disabled: false }),
        expect.objectContaining({ value: "mysql", label: "MySQL", disabled: true }),
        expect.objectContaining({ value: "mariadb", label: "MariaDB", disabled: true }),
      ]),
    );
    expect(model.fields.themeAccent.value).toBe("rose");
    expect(model.fields.host.value).toBe("db.internal");
    expect(model.fields.password.inputType).toBe("password");
    expect(model.actions).toEqual({
      submit: "Save",
      testConnection: "Test Connection",
      cancel: "Cancel",
    });
  });

  it("falls back to adapter theme defaults when saved theme values are invalid", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "Production",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "app",
      username: "app",
      password: "secret",
      themeAccent: "chartreuse",
      themeIcon: "spaceship",
    });

    expect(model.theme.badgeLabel).toBe("PostgreSQL");
    expect(model.theme.accent).toBe("violet");
    expect(model.theme.icon).toBe("elephant");
    expect(model.fields.themeAccent.value).toBe("chartreuse");
    expect("advanced" in model).toBe(false);
  });

  it("localizes profile form static strings", () => {
    const localizer = createFallbackLocalizer({
      "profileForm.title": "새 연결",
      "profileForm.subtitle": "GPTDBA에서 재사용할 데이터베이스 연결 프로필을 저장합니다.",
      "profileForm.sections.primaryTitle": "연결 정보",
      "profileForm.fields.name.label": "연결 이름",
      "profileForm.fields.adapterId.label": "데이터베이스 유형",
      "profileForm.fields.themeAccent.label": "테마 강조색",
      "profileForm.fields.host.label": "호스트",
      "profileForm.fields.port.label": "포트",
      "profileForm.fields.database.label": "데이터베이스",
      "profileForm.fields.username.label": "사용자 이름",
      "profileForm.fields.password.label": "비밀번호",
      "profileForm.actions.submit": "저장",
      "profileForm.actions.testConnection": "연결 테스트",
      "profileForm.actions.cancel": "취소",
    });

    const model = createDatabaseProfileFormPresentationModel(
      {
        name: "Production",
        adapterId: "postgres",
        host: "db.internal",
        port: "5432",
        database: "app",
        username: "app",
        password: "secret",
        themeAccent: "rose",
        themeIcon: "rocket",
      },
      localizer,
    );

    expect(model.title).toBe("새 연결");
    expect(model.subtitle).toBe("GPTDBA에서 재사용할 데이터베이스 연결 프로필을 저장합니다.");
    expect(model.sections.primaryTitle).toBe("연결 정보");
    expect(model.fields.name.label).toBe("연결 이름");
    expect(model.fields.adapterId.options[0].label).toBe("PostgreSQL");
    expect(model.actions).toEqual({
      submit: "저장",
      testConnection: "연결 테스트",
      cancel: "취소",
    });
  });
});
