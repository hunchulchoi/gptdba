import { DatabaseProfileFormModel } from "./databaseProfileForm";
import {
  DATABASE_PROFILE_FORM_ADAPTER_OPTIONS,
  DATABASE_PROFILE_THEME_ACCENT_OPTIONS,
  DatabaseProfileThemeOption,
  DatabaseProfileThemeAccent,
  ResolvedDatabaseProfileTheme,
  isDatabaseProfileThemeAccent,
  resolveDatabaseProfileTheme,
} from "./databaseProfileTheme";

export interface DatabaseProfileFormFieldModel {
  label: string;
  placeholder?: string;
  value: string;
  inputType?: "text" | "number" | "password";
  description?: string;
}

export interface DatabaseProfileFormSelectOption {
  value: string;
  label: string;
  disabled: boolean;
  icon?: string;
}

export interface DatabaseProfileFormSelectFieldModel {
  label: string;
  value: string;
  options: DatabaseProfileFormSelectOption[];
}

export interface DatabaseProfileFormPresentationModel {
  title: string;
  subtitle: string;
  theme: ResolvedDatabaseProfileTheme;
  sections: {
    primaryTitle: string;
  };
  fields: {
    name: DatabaseProfileFormFieldModel;
    adapterId: DatabaseProfileFormSelectFieldModel;
    themeAccent: {
      label: string;
      value: string;
      options: DatabaseProfileThemeOption<DatabaseProfileThemeAccent>[];
    };
    host: DatabaseProfileFormFieldModel;
    port: DatabaseProfileFormFieldModel;
    database: DatabaseProfileFormFieldModel;
    username: DatabaseProfileFormFieldModel;
    password: DatabaseProfileFormFieldModel;
  };
  actions: {
    submit: string;
    testConnection: string;
    cancel: string;
  };
}

export function createDatabaseProfileFormPresentationModel(
  model: DatabaseProfileFormModel,
): DatabaseProfileFormPresentationModel {
  const themeAccent = isDatabaseProfileThemeAccent(model.themeAccent) ? model.themeAccent : undefined;

  return {
    title: "New Connection",
    subtitle: "Save a reusable database connection profile for GPTDBA.",
    theme: resolveDatabaseProfileTheme(model.adapterId, {
      accent: themeAccent,
    }),
    sections: {
      primaryTitle: "Connection details",
    },
    fields: {
      name: {
        label: "Connection name",
        placeholder: "Production Postgres",
        value: model.name,
        inputType: "text",
      },
      adapterId: {
        label: "Database type",
        value: model.adapterId,
        options: DATABASE_PROFILE_FORM_ADAPTER_OPTIONS,
      },
      themeAccent: {
        label: "Theme accent",
        value: model.themeAccent,
        options: DATABASE_PROFILE_THEME_ACCENT_OPTIONS,
      },
      host: {
        label: "Host",
        value: model.host,
        inputType: "text",
      },
      port: {
        label: "Port",
        value: model.port,
        inputType: "number",
      },
      database: {
        label: "Database",
        placeholder: "app",
        value: model.database,
        inputType: "text",
      },
      username: {
        label: "Username",
        placeholder: "postgres",
        value: model.username,
        inputType: "text",
      },
      password: {
        label: "Password",
        value: model.password,
        inputType: "password",
      },
    },
    actions: {
      submit: "Save",
      testConnection: "Test Connection",
      cancel: "Cancel",
    },
  };
}
