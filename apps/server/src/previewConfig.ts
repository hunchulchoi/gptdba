/** Row-preview switches (GPTWEB-14). A malformed value stops the start instead of being ignored. */
export interface PreviewConfig {
  /** GPTDBA_PREVIEW_ENABLED (default true): server-wide switch. Off = no preview for anyone, admins included. */
  enabled: boolean;
  /** GPTDBA_PREVIEW_MAX_ROWS (1..100, default 100): the most rows one preview returns. */
  maxRows: number;
}

export const PREVIEW_ROWS_CEILING = 100;

export function loadPreviewConfig(env: Record<string, string | undefined>): PreviewConfig {
  let enabled = true;
  const rawEnabled = env.GPTDBA_PREVIEW_ENABLED?.trim().toLowerCase();
  if (rawEnabled) {
    if (["true", "on", "1", "yes"].includes(rawEnabled)) enabled = true;
    else if (["false", "off", "0", "no"].includes(rawEnabled)) enabled = false;
    else throw new Error("GPTDBA_PREVIEW_ENABLED must be true or false");
  }
  let maxRows = PREVIEW_ROWS_CEILING;
  const rawRows = env.GPTDBA_PREVIEW_MAX_ROWS?.trim();
  if (rawRows) {
    const value = Number(rawRows);
    if (!Number.isInteger(value) || value < 1 || value > PREVIEW_ROWS_CEILING) {
      throw new Error(`GPTDBA_PREVIEW_MAX_ROWS must be an integer between 1 and ${PREVIEW_ROWS_CEILING}`);
    }
    maxRows = value;
  }
  return { enabled, maxRows };
}
