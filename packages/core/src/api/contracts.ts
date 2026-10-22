/** Uniform error body returned by every non-2xx API response. */
export interface ApiError {
  code: string;
  message: string;
}

export function isApiError(value: unknown): value is ApiError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.message === "string";
}

export interface HealthDbConnected {
  connected: true;
  extensions: Record<string, string>;
}

export interface HealthDbUnreachable {
  connected: false;
  /** Error code only (e.g. ECONNREFUSED); never a message or connection string. */
  error: string;
}

/** Application schema migration state: the server refuses API traffic while `current` is behind `expected`. */
export interface HealthSchemaStatus {
  expected: number;
  /** Newest applied migration; null when the schema was never migrated or could not be read. */
  current: number | null;
  ok: boolean;
  /** Error code only (e.g. TIMEOUT) when the check itself failed; never a message. */
  error?: string;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  db: HealthDbConnected | HealthDbUnreachable;
  /** Present when the server was started with a schema version check. */
  schema?: HealthSchemaStatus;
}
