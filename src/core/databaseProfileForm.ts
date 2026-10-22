import { DatabaseProfileInput } from "../profiles/databaseProfiles";
import {
  DatabaseProfileThemeOverride,
  formatSupportedDatabaseProfileFormAdapters,
  isSupportedDatabaseProfileFormAdapterId,
  isDatabaseProfileThemeAccent,
  isDatabaseProfileThemeIcon,
} from "./databaseProfileTheme";

export interface DatabaseProfileFormSubmission {
  name: string;
  adapterId: string;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
  themeAccent: string;
  themeIcon?: string;
}

export interface DatabaseProfileFormModel extends DatabaseProfileFormSubmission {}

export function createDatabaseProfileFormModel(): DatabaseProfileFormModel {
  return {
    name: "",
    adapterId: "postgres",
    host: "localhost",
    port: "5432",
    database: "",
    username: "",
    password: "",
    themeAccent: "",
    themeIcon: "",
  };
}

export function parseDatabaseProfileFormSubmission(
  submission: DatabaseProfileFormSubmission,
): DatabaseProfileInput {
  const name = requireTrimmedField(submission.name, "Name");
  const adapterId = submission.adapterId.trim();
  if (!isSupportedDatabaseProfileFormAdapterId(adapterId)) {
    throw new Error(
      `Unsupported adapter: ${adapterId || "unknown"}. Supported adapters: ${formatSupportedDatabaseProfileFormAdapters()}.`,
    );
  }
  const host = requireTrimmedField(submission.host, "Host");
  const database = requireTrimmedField(submission.database, "Database");
  const username = requireTrimmedField(submission.username, "Username");

  const portText = submission.port.trim();
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port <= 0) {
    throw new Error("Port must be a positive number.");
  }
  if (port > 65535) {
    throw new Error("Port must be between 1 and 65535.");
  }

  const theme = parseThemeOverride(submission.themeAccent, submission.themeIcon ?? "");

  return {
    name,
    adapterId,
    host,
    port,
    database,
    username,
    password: submission.password,
    theme,
  };
}

function requireTrimmedField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function parseThemeOverride(themeAccent: string, themeIcon: string): DatabaseProfileThemeOverride | undefined {
  const accent = themeAccent.trim();
  const icon = themeIcon.trim();
  const theme: DatabaseProfileThemeOverride = {};

  if (accent) {
    if (!isDatabaseProfileThemeAccent(accent)) {
      throw new Error(`Unsupported theme accent: ${accent}.`);
    }
    theme.accent = accent;
  }

  if (icon) {
    if (!isDatabaseProfileThemeIcon(icon)) {
      throw new Error(`Unsupported theme icon: ${icon}.`);
    }
    theme.icon = icon;
  }

  return theme.accent || theme.icon ? theme : undefined;
}
