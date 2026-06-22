import { DatabaseProfileFormModel } from "./databaseProfileForm";
import {
  DATABASE_PROFILE_FORM_ADAPTER_OPTIONS,
  DATABASE_PROFILE_THEME_ACCENT_OPTIONS,
  DatabaseProfileThemeAccent,
  DatabaseProfileThemeOption,
  ResolvedDatabaseProfileTheme,
  isDatabaseProfileThemeAccent,
  resolveDatabaseProfileTheme,
} from "./databaseProfileTheme";
import { defaultLocalizer, Localizer } from "./i18n";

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
  sections: { primaryTitle: string };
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
  actions: { submit: string; testConnection: string; cancel: string };
}

export function createDatabaseProfileFormPresentationModel(
  model: DatabaseProfileFormModel,
  localizer: Localizer = defaultLocalizer,
): DatabaseProfileFormPresentationModel {
  const themeAccent = isDatabaseProfileThemeAccent(model.themeAccent) ? model.themeAccent : undefined;

  return {
    title: localizer.t("profileForm.title"),
    subtitle: localizer.t("profileForm.subtitle"),
    theme: resolveDatabaseProfileTheme(model.adapterId, {
      accent: themeAccent,
    }),
    sections: {
      primaryTitle: localizer.t("profileForm.sections.primaryTitle"),
    },
    fields: {
      name: {
        label: localizer.t("profileForm.fields.name.label"),
        placeholder: localizer.t("profileForm.fields.name.placeholder"),
        value: model.name,
        inputType: "text",
      },
      adapterId: {
        label: localizer.t("profileForm.fields.adapterId.label"),
        value: model.adapterId,
        options: DATABASE_PROFILE_FORM_ADAPTER_OPTIONS,
      },
      themeAccent: {
        label: localizer.t("profileForm.fields.themeAccent.label"),
        value: model.themeAccent,
        options: DATABASE_PROFILE_THEME_ACCENT_OPTIONS,
      },
      host: {
        label: localizer.t("profileForm.fields.host.label"),
        value: model.host,
        inputType: "text",
      },
      port: {
        label: localizer.t("profileForm.fields.port.label"),
        value: model.port,
        inputType: "number",
      },
      database: {
        label: localizer.t("profileForm.fields.database.label"),
        placeholder: localizer.t("profileForm.fields.database.placeholder"),
        value: model.database,
        inputType: "text",
      },
      username: {
        label: localizer.t("profileForm.fields.username.label"),
        placeholder: localizer.t("profileForm.fields.username.placeholder"),
        value: model.username,
        inputType: "text",
      },
      password: {
        label: localizer.t("profileForm.fields.password.label"),
        value: model.password,
        inputType: "password",
      },
    },
    actions: {
      submit: localizer.t("profileForm.actions.submit"),
      testConnection: localizer.t("profileForm.actions.testConnection"),
      cancel: localizer.t("profileForm.actions.cancel"),
    },
  };
}
