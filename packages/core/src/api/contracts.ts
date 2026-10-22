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

export interface HealthResponse {
  status: "ok" | "degraded";
  db: HealthDbConnected | HealthDbUnreachable;
}
