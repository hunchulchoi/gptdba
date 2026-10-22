import type { ApiError, HealthResponse } from "@gptdba/core";

export type HealthResult =
  | { kind: "ok"; health: HealthResponse }
  | { kind: "degraded"; health: HealthResponse }
  | { kind: "error"; message: string };

type FetchLike = (input: string) => Promise<Response>;

// Web-local guard: core is CJS and is imported for types only.
function isApiError(value: unknown): value is ApiError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const v = value as { code?: unknown; message?: unknown };
  return typeof v.code === "string" && typeof v.message === "string";
}

function isHealthResponse(value: unknown): value is HealthResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const v = value as { status?: unknown; db?: unknown };
  return (v.status === "ok" || v.status === "degraded") && typeof v.db === "object" && v.db !== null;
}

export async function fetchHealth(fetchImpl: FetchLike = (input) => fetch(input)): Promise<HealthResult> {
  let response: Response;
  try {
    response = await fetchImpl("/api/v1/health");
  } catch {
    return { kind: "error", message: "Network error" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "error", message: `HTTP ${response.status}` };
  }
  if (isHealthResponse(body)) {
    return { kind: body.status === "ok" ? "ok" : "degraded", health: body };
  }
  if (isApiError(body)) {
    return { kind: "error", message: body.message };
  }
  return { kind: "error", message: `HTTP ${response.status}` };
}
