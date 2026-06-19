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
    expect(model.theme.icon).toBe("rocket");
    expect(model.sections.primaryTitle).toBe("Connection details");
    expect(model.sections.advancedTitle).toBe("Advanced settings");
    expect(model.fields.name.label).toBe("Connection name");
    expect(model.fields.adapterId.label).toBe("Database type");
    expect(model.fields.adapterId.value).toBe("postgres");
    expect(model.fields.adapterId.options).toEqual([
      { value: "postgres", label: "PostgreSQL", disabled: false, icon: "Pg" },
      { value: "oracle", label: "Oracle", disabled: false, icon: "Ora" },
      { value: "mysql", label: "MySQL", disabled: true, icon: "My" },
      { value: "mariadb", label: "MariaDB", disabled: true, icon: "Ma" },
      { value: "sqlite", label: "SQLite", disabled: true, icon: "Sq" },
    ]);
    expect(model.fields.adapterId.options[0]?.icon).toBe("Pg");
    expect(model.fields.adapterId.options[1]?.icon).toBe("Ora");
    expect(model.fields.host.value).toBe("db.internal");
    expect(model.fields.port.value).toBe("5432");
    expect(model.advanced.title).toBe("Advanced settings");
    expect(model.advanced.themeAccent.options.map((option) => option.value)).toEqual([
      "violet",
      "rose",
      "amber",
      "emerald",
    ]);
    expect(model.advanced.themeAccent.options[1]?.color).toBe("#e46b93");
    expect(model.advanced.themeIcon.options.map((option) => option.value)).toEqual([
      "elephant",
      "rocket",
      "dolphin",
      "leaf",
      "cube",
    ]);
    expect(model.advanced.themeIcon.options[1]?.icon).toBe("R");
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
    expect(model.advanced.themeAccent.value).toBe("");
    expect(model.advanced.themeIcon.value).toBe("");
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
    expect(model.advanced.themeAccent.value).toBe("chartreuse");
    expect(model.advanced.themeIcon.value).toBe("spaceship");
  });
});
