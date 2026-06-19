import { describe, expect, it } from "vitest";
import { createDatabaseProfileFormPresentationModel } from "../src/core/databaseProfileFormPresentationModel";

describe("databaseProfileFormPresentationModel", () => {
  it("builds a grouped, theme-aware profile form model", () => {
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
    expect(model.fields.adapterId.options).toEqual([
      { value: "postgres", label: "PostgreSQL", disabled: false, icon: "Pg", iconSvg: expect.any(String), defaultAccent: "violet", defaultPort: "5432" },
      { value: "oracle", label: "Oracle", disabled: false, icon: "Ora", iconSvg: expect.any(String), defaultAccent: "rose", defaultPort: "1521" },
      { value: "mysql", label: "MySQL", disabled: true, icon: "My", iconSvg: expect.any(String), defaultAccent: "amber", defaultPort: "3306" },
      { value: "mariadb", label: "MariaDB", disabled: true, icon: "Ma", iconSvg: expect.any(String), defaultAccent: "rose", defaultPort: "3306" },
      { value: "sqlite", label: "SQLite", disabled: true, icon: "Sq", iconSvg: expect.any(String), defaultAccent: "emerald", defaultPort: "" },
    ]);
    expect(model.fields.adapterId.options[0]?.icon).toBe("Pg");
    expect(model.fields.adapterId.options[0]?.iconSvg).toContain("<svg");
    expect(model.fields.adapterId.options[1]?.icon).toBe("Ora");
    expect(model.fields.adapterId.options[1]?.iconSvg).toContain("#f80000");
    expect(model.fields.adapterId.options[1]?.defaultPort).toBe("1521");
    expect(model.fields.host.value).toBe("db.internal");
    expect(model.fields.port.value).toBe("5432");
    expect(model.fields.themeAccent.options.map((option) => option.value)).toEqual([
      "violet",
      "rose",
      "amber",
      "emerald",
    ]);
    expect(model.fields.themeAccent.options[1]?.color).toBe("#e46b93");
    expect("advanced" in model).toBe(false);
    expect(model.actions.submit).toBe("Save");
    expect(model.actions.testConnection).toBe("Test Connection");
    expect(model.actions.cancel).toBe("Cancel");
  });

  it("falls back to adapter defaults when theme overrides are blank", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "",
      adapterId: "postgres",
      host: "localhost",
      port: "5432",
      database: "",
      username: "",
      password: "",
      themeAccent: "",
      themeIcon: "",
    });

    expect(model.theme.badgeLabel).toBe("PostgreSQL");
    expect(model.theme.accent).toBe("violet");
    expect(model.theme.icon).toBe("elephant");
    expect(model.fields.themeAccent.value).toBe("");
    expect(model.fields.password.inputType).toBe("password");
  });

  it("ignores invalid raw theme values when resolving theme metadata", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "Odd Theme",
      adapterId: "postgres",
      host: "localhost",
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
});
