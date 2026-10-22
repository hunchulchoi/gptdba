import { InvalidArgumentError } from "../errors";
import { normalizeExclusionRules } from "./exclusionRules";

export const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
export const LOGIN_PATTERN = /^[a-z0-9._-]{2,64}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ConnectionInput {
  name: string;
  adapterId: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  /** Non-secret settings only. */
  options?: Record<string, unknown>;
}

export type ConnectionPatch = Partial<ConnectionInput>;

/**
 * Semantic-search opt-in of a connection (GPTWEB-18 §1), stored in `options.semanticSearch`. Owned by
 * `ConnectionRepository.setSemanticSearch`: create/update ignore any value in `options`, so an options patch can
 * neither switch the feature on (nothing is sent to the embedding provider before an admin approved it) nor drop it.
 */
export interface SemanticSearchSettings {
  enabled: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
}

export const SEMANTIC_OFF: SemanticSearchSettings = { enabled: false, approvedBy: null, approvedAt: null };

/** Settings stored in a connection's options; anything missing or malformed reads as "off". */
export function readSemanticSettings(options: Record<string, unknown> | undefined): SemanticSearchSettings {
  const stored = options?.semanticSearch as Partial<SemanticSearchSettings> | undefined;
  if (typeof stored !== "object" || stored === null || stored.enabled !== true) {
    return { ...SEMANTIC_OFF };
  }
  return {
    enabled: true,
    approvedBy: typeof stored.approvedBy === "string" ? stored.approvedBy : null,
    approvedAt: typeof stored.approvedAt === "string" ? stored.approvedAt : null,
  };
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidArgumentError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/** Validates (and trims) the fields present; shared by every ConnectionRepository so backends agree. */
export function normalizeConnectionFields<T extends ConnectionPatch>(patch: T): T {
  const result: ConnectionPatch = { ...patch };
  for (const field of ["name", "host", "databaseName", "username"] as const) {
    if (field in patch) {
      result[field] = requireText(patch[field], field);
    }
  }
  if ("adapterId" in patch && (typeof patch.adapterId !== "string" || !ADAPTER_ID_PATTERN.test(patch.adapterId))) {
    throw new InvalidArgumentError("adapterId is invalid");
  }
  if ("port" in patch && (!Number.isInteger(patch.port) || (patch.port as number) < 1 || (patch.port as number) > 65535)) {
    throw new InvalidArgumentError("port must be an integer between 1 and 65535");
  }
  if ("options" in patch && (typeof patch.options !== "object" || patch.options === null || Array.isArray(patch.options))) {
    throw new InvalidArgumentError("options must be an object");
  }
  if (result.options && "indexExclusions" in result.options) {
    result.options = { ...result.options, indexExclusions: normalizeExclusionRules(result.options.indexExclusions) };
  }
  if (result.options && "semanticSearch" in result.options) {
    const { semanticSearch: _owned, ...rest } = result.options;
    result.options = rest;
  }
  return result as T;
}

export function normalizeLogin(login: string): string {
  const normalized = String(login).trim().toLowerCase();
  if (!LOGIN_PATTERN.test(normalized)) {
    throw new InvalidArgumentError("login must be 2-64 characters of a-z, 0-9, '.', '_' or '-'");
  }
  return normalized;
}

/** Lowercase, validated uuid text, or null. Secrets are bound (AAD) to this exact spelling, so every entry point uses it. */
export function canonicalUuid(id: unknown): string | null {
  return typeof id === "string" && UUID_PATTERN.test(id) ? id.toLowerCase() : null;
}
