export const DATABASE_PROFILE_THEME_ACCENTS = ["violet", "rose", "amber", "emerald"] as const;
export const DATABASE_PROFILE_THEME_ICONS = ["elephant", "dolphin", "leaf", "cube", "rocket"] as const;

export type DatabaseProfileThemeAccent = (typeof DATABASE_PROFILE_THEME_ACCENTS)[number];
export type DatabaseProfileThemeIcon = (typeof DATABASE_PROFILE_THEME_ICONS)[number];

export interface DatabaseProfileThemeOverride {
  accent?: DatabaseProfileThemeAccent;
  icon?: DatabaseProfileThemeIcon;
}

export interface ResolvedDatabaseProfileTheme {
  accent: DatabaseProfileThemeAccent;
  icon: DatabaseProfileThemeIcon;
  badgeLabel: string;
  dbmsIcon: string;
}

export interface DatabaseProfileThemeOption<T extends string> {
  value: T;
  label: string;
  color?: string;
  icon?: string;
}

export interface DatabaseProfileFormAdapterOption {
  value: string;
  label: string;
  disabled: boolean;
  icon: string;
}

export const DATABASE_PROFILE_THEME_DEFAULTS = {
  postgres: {
    accent: "violet",
    icon: "elephant",
    badgeLabel: "PostgreSQL",
    dbmsIcon: "Pg",
  },
  oracle: {
    accent: "rose",
    icon: "cube",
    badgeLabel: "Oracle",
    dbmsIcon: "Ora",
  },
  mysql: {
    accent: "amber",
    icon: "dolphin",
    badgeLabel: "MySQL",
    dbmsIcon: "My",
  },
  mariadb: {
    accent: "rose",
    icon: "leaf",
    badgeLabel: "MariaDB",
    dbmsIcon: "Ma",
  },
  sqlite: {
    accent: "emerald",
    icon: "cube",
    badgeLabel: "SQLite",
    dbmsIcon: "Sq",
  },
} satisfies Record<string, ResolvedDatabaseProfileTheme>;

export type DatabaseProfileThemeAdapterId = keyof typeof DATABASE_PROFILE_THEME_DEFAULTS;

export const DATABASE_PROFILE_FORM_SUPPORTED_ADAPTER_IDS = ["postgres", "oracle"] as const;

export type SupportedDatabaseProfileFormAdapterId =
  (typeof DATABASE_PROFILE_FORM_SUPPORTED_ADAPTER_IDS)[number];

const fallbackTheme: ResolvedDatabaseProfileTheme = {
  accent: "violet",
  icon: "rocket",
  badgeLabel: "Database",
  dbmsIcon: "DB",
};

const themeAccents = new Set<DatabaseProfileThemeAccent>(DATABASE_PROFILE_THEME_ACCENTS);
const themeIcons = new Set<DatabaseProfileThemeIcon>(DATABASE_PROFILE_THEME_ICONS);

export const DATABASE_PROFILE_THEME_ACCENT_OPTIONS: DatabaseProfileThemeOption<DatabaseProfileThemeAccent>[] = [
  { value: "violet", label: "Violet", color: "#7c6cff" },
  { value: "rose", label: "Rose", color: "#e46b93" },
  { value: "amber", label: "Amber", color: "#d39b29" },
  { value: "emerald", label: "Emerald", color: "#2ea46f" },
];

export const DATABASE_PROFILE_THEME_ICON_OPTIONS: DatabaseProfileThemeOption<DatabaseProfileThemeIcon>[] = [
  { value: "elephant", label: "Elephant", icon: "E" },
  { value: "rocket", label: "Rocket", icon: "R" },
  { value: "dolphin", label: "Dolphin", icon: "D" },
  { value: "leaf", label: "Leaf", icon: "L" },
  { value: "cube", label: "Cube", icon: "C" },
];

export const DATABASE_PROFILE_FORM_ADAPTER_OPTIONS: DatabaseProfileFormAdapterOption[] = Object.entries(
  DATABASE_PROFILE_THEME_DEFAULTS,
).map(([value, theme]) => ({
  value,
  label: theme.badgeLabel,
  disabled: !(DATABASE_PROFILE_FORM_SUPPORTED_ADAPTER_IDS as readonly string[]).includes(value),
  icon: theme.dbmsIcon,
}));

export function isDatabaseProfileThemeAccent(value: string): value is DatabaseProfileThemeAccent {
  return themeAccents.has(value as DatabaseProfileThemeAccent);
}

export function isDatabaseProfileThemeIcon(value: string): value is DatabaseProfileThemeIcon {
  return themeIcons.has(value as DatabaseProfileThemeIcon);
}

export function isSupportedDatabaseProfileFormAdapterId(
  value: string,
): value is SupportedDatabaseProfileFormAdapterId {
  return (DATABASE_PROFILE_FORM_SUPPORTED_ADAPTER_IDS as readonly string[]).includes(value);
}

export function formatSupportedDatabaseProfileFormAdapters(): string {
  return DATABASE_PROFILE_FORM_SUPPORTED_ADAPTER_IDS.join(", ");
}

export function resolveDatabaseProfileTheme(
  adapterId: string,
  override?: DatabaseProfileThemeOverride,
): ResolvedDatabaseProfileTheme {
  const base = DATABASE_PROFILE_THEME_DEFAULTS[adapterId as DatabaseProfileThemeAdapterId] ?? fallbackTheme;
  return {
    accent: override?.accent ?? base.accent,
    icon: override?.icon ?? base.icon,
    badgeLabel: base.badgeLabel,
    dbmsIcon: base.dbmsIcon,
  };
}
