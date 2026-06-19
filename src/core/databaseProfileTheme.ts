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
  dbmsIconSvg: string;
  defaultPort: string;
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
  iconSvg?: string;
  defaultAccent: DatabaseProfileThemeAccent;
  defaultPort: string;
}

export const DATABASE_PROFILE_THEME_DEFAULTS = {
  postgres: {
    accent: "violet",
    icon: "elephant",
    badgeLabel: "PostgreSQL",
    dbmsIcon: "Pg",
    defaultPort: "5432",
    dbmsIconSvg:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="6" fill="#336791"/><path d="M8 6.6h5.2c2.1 0 3.6 1.3 3.6 3.2 0 1.9-1.5 3.2-3.6 3.2h-2.4v3.9H8V6.6Zm2.8 2.3v1.9H13c.7 0 1.1-.4 1.1-1s-.4-.9-1.1-.9h-2.2Z" fill="#fff"/><path d="M6.6 15.9c2.9 1.9 6.9 1.9 10.8 0" fill="none" stroke="#9ed2f0" stroke-width="1.1" stroke-linecap="round"/></svg>',
  },
  oracle: {
    accent: "rose",
    icon: "cube",
    badgeLabel: "Oracle",
    dbmsIcon: "Ora",
    defaultPort: "1521",
    dbmsIconSvg:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5.5" width="19" height="13" rx="6.5" fill="#f80000"/><rect x="5.1" y="8.1" width="13.8" height="7.8" rx="3.9" fill="#fff"/><rect x="7.7" y="10" width="8.6" height="4" rx="2" fill="#f80000"/></svg>',
  },
  mysql: {
    accent: "amber",
    icon: "dolphin",
    badgeLabel: "MySQL",
    dbmsIcon: "My",
    defaultPort: "3306",
    dbmsIconSvg:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="#00758f"/><path d="M6 14.5c3.2-4.3 6.8-6.2 12-6.2-1.7 1-2.8 2.1-3.4 3.3 1.6.3 2.8 1.1 3.9 2.4-2.2-.7-4.1-.8-5.9-.3-1.7.5-3.5 1.4-5.3 2.8l-1.3-2Z" fill="#f29111"/><path d="M8.3 13.9c1.4-.7 2.7-1.1 4.1-1.2" stroke="#fff" stroke-width="1.1" stroke-linecap="round"/></svg>',
  },
  mariadb: {
    accent: "rose",
    icon: "leaf",
    badgeLabel: "MariaDB",
    dbmsIcon: "Ma",
    defaultPort: "3306",
    dbmsIconSvg:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="#003545"/><path d="M5.5 13.4c3.3-4.8 8.3-6 13.1-4.6-2.1.9-3.4 2.4-4 4.4 1.5.4 2.6 1.1 3.4 2.2-2.1-.6-4.1-.4-6 .6-1.8.9-3.2 1.5-4.4 1.3-1-.2-1.7-1.4-2.1-3.9Z" fill="#c49a6c"/><path d="M8.1 13.9c1.8-1 3.8-1.5 6-1.5" stroke="#fff" stroke-width="1" stroke-linecap="round"/></svg>',
  },
  sqlite: {
    accent: "emerald",
    icon: "cube",
    badgeLabel: "SQLite",
    dbmsIcon: "Sq",
    defaultPort: "",
    dbmsIconSvg:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="13" height="18" rx="2.5" fill="#0f80cc"/><path d="M17 4.5c1.6 2.8 1.6 6.5-.1 10.8-1.1 2.7-2.7 4.7-4.9 6 1-3.9 1.1-7 .4-9.3-.8-2.4-2.2-4.4-4.2-6 2.7-1.3 5.6-1.8 8.8-1.5Z" fill="#6fc7ef"/><path d="M7 8h5.5M7 11h6M7 14h4.5" stroke="#fff" stroke-width="1.1" stroke-linecap="round"/></svg>',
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
  defaultPort: "",
  dbmsIconSvg:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="6" rx="7" ry="3" fill="#7c6cff"/><path d="M5 6v9c0 1.7 3.1 3 7 3s7-1.3 7-3V6" fill="#5e54d8"/><path d="M5 10c0 1.7 3.1 3 7 3s7-1.3 7-3" fill="none" stroke="#fff" opacity=".75"/></svg>',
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
  iconSvg: theme.dbmsIconSvg,
  defaultAccent: theme.accent,
  defaultPort: theme.defaultPort,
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
    dbmsIconSvg: base.dbmsIconSvg,
    defaultPort: base.defaultPort,
  };
}
