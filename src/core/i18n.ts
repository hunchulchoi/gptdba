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
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;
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
