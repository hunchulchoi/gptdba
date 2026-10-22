import { Localizer } from "./i18n";

/**
 * Formats a statistics-based row count estimate. `undefined` is unknown and must never render as 0.
 */
export function formatRowCountEstimate(localizer: Localizer, rowCount: number | undefined, analyzedAt?: string): string {
  if (rowCount === undefined) {
    return localizer.t("rowCount.unknown");
  }

  const count = rowCount.toLocaleString("en-US");
  const date = formatStatisticsDate(analyzedAt);
  const key = rowCount === 1 ? "rowCount.knownOne" : "rowCount.known";
  return date === undefined ? localizer.t(key, { count }) : localizer.t(`${key}WithDate`, { count, date });
}

function formatStatisticsDate(analyzedAt: string | undefined): string | undefined {
  if (!analyzedAt) {
    return undefined;
  }

  const parsed = new Date(analyzedAt);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }

  // Local calendar date: a stats run at 00:30 KST must not show the previous UTC day.
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}
