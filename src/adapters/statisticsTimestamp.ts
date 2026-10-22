/** Normalizes a driver-returned statistics timestamp (Date or string) to ISO, or undefined if absent/invalid. */
export function normalizeStatisticsTimestamp(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
