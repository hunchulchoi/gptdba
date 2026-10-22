export const EN_MESSAGES = {
  "status.noActiveDatabase.text": "GPTDBA: No active database",
  "status.noActiveDatabase.tooltip": "No active database profile selected",
  "status.activeDatabase.text": "GPTDBA: {name} · {indexedText}",
  "status.activeDatabase.tooltip": "Active database profile: {name}",
  "status.indexedAt": "Indexed {time}",
  "status.notIndexedYet": "Not indexed yet",
  "results.search.title": "Search Results",
  "results.sqlDraft.title": "SQL Draft",
  "results.impact.title": "Impact Analysis",
  "profiles.select.title": "Select the active database profile",
  "profiles.select.empty": "No database profiles yet. Run GPTDBA: Add Database Profile first.",
  "profiles.select.active": "Active",
  "semanticRelation.title": "Add Semantic Relation",
  "semanticRelation.sourceTableId.label": "Source table id",
  "semanticRelation.sourceColumnId.label": "Optional source column id",
  "semanticRelation.targetTableId.label": "Target table id",
  "semanticRelation.targetColumnId.label": "Optional target column id",
  "semanticRelation.label.label": "Label",
  "semanticRelation.label.placeholder": "business customer",
  "semanticRelation.note.label": "Optional note",
  "semanticRelation.note.placeholder": "orders.customer_id maps to business customer",
  "semanticRelation.actions.submit": "Save Relation",
  "semanticRelation.actions.cancel": "Cancel",
  "profileForm.title": "New Connection",
  "profileForm.subtitle": "Save a reusable database connection profile for GPTDBA.",
  "profileForm.sections.primaryTitle": "Connection details",
  "profileForm.fields.name.label": "Connection name",
  "profileForm.fields.name.placeholder": "Production Postgres",
  "profileForm.fields.adapterId.label": "Database type",
  "profileForm.fields.themeAccent.label": "Theme accent",
  "profileForm.fields.host.label": "Host",
  "profileForm.fields.port.label": "Port",
  "profileForm.fields.database.label": "Database",
  "profileForm.fields.database.placeholder": "app",
  "profileForm.fields.username.label": "Username",
  "profileForm.fields.username.placeholder": "postgres",
  "profileForm.fields.password.label": "Password",
  "profileForm.actions.submit": "Save",
  "profileForm.actions.testConnection": "Test Connection",
  "profileForm.actions.cancel": "Cancel",
  "tree.emptyMetadata.label": "No indexed metadata found",
  "tree.emptyMetadata.description": "Run GPTDBA: Index Database Metadata",
  "tree.emptyMetadata.tooltip": "Index active database show schemas, tables, columns here.",
  "webview.profileForm.documentTitle": "Add Database Profile",
  "rowCount.known": "{count} rows",
  "rowCount.knownWithDate": "{count} rows (stats {date})",
  "rowCount.knownOne": "{count} row",
  "rowCount.knownOneWithDate": "{count} row (stats {date})",
  "rowCount.unknown": "Row count unknown",
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;

/** Korean overrides for strings rendered by IDE-neutral core/view code (not VS Code l10n bundles). */
export const KO_MESSAGES: Partial<Record<MessageKey, string>> = {
  "rowCount.known": "{count}행",
  "rowCount.knownWithDate": "{count}행 (통계 {date})",
  "rowCount.knownOne": "{count}행",
  "rowCount.knownOneWithDate": "{count}행 (통계 {date})",
  "rowCount.unknown": "행 수 미확인",
};
export type MessageValues = Record<string, string | number | boolean | undefined>;

export interface Localizer {
  t(key: MessageKey, values?: MessageValues): string;
}

export function formatMessage(template: string, values: MessageValues = {}): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}

export function createFallbackLocalizer(
  messages: Partial<Record<MessageKey, string>> = {},
): Localizer {
  return {
    t: (key, values) => formatMessage(messages[key] ?? EN_MESSAGES[key], values),
  };
}

export function createLocalizerFromLookup(lookup: (key: MessageKey) => string | undefined): Localizer {
  return {
    t: (key, values) => formatMessage(lookup(key) ?? EN_MESSAGES[key], values),
  };
}

export const defaultLocalizer = createFallbackLocalizer();

export function createLocalizerForLanguage(language: string | undefined): Localizer {
  return createFallbackLocalizer(language?.toLowerCase().startsWith("ko") ? KO_MESSAGES : {});
}
