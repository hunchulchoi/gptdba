/**
 * An error with an explicit HTTP status and a fixed, safe message. `source` is the original failure (driver error
 * and so on); it is only ever logged (through `getDiagnostic`), never serialized.
 */
export class HttpApiError extends Error {
  constructor(
    readonly status: number,
    readonly apiCode: string,
    message: string,
    readonly source?: unknown,
  ) {
    super(message);
    this.name = "HttpApiError";
  }
}

/**
 * Optimistic-concurrency loss on an overlay write (GPTWEB-11): 409 whose body also carries the stored value
 * (`current`, null when it was deleted) so the web can show a comparison. Nothing else is exposed.
 */
export class VersionConflictApiError extends HttpApiError {
  constructor(readonly current: unknown) {
    super(409, "VERSION_CONFLICT", "Someone else changed this item first");
    this.name = "VersionConflictApiError";
  }
}

/** HTTP status for typed domain errors. Codes not listed here are server errors. */
export const STATUS_BY_CODE: Record<string, number> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  CONFLICT: 409,
  IN_USE: 409,
  TOKEN_LIMIT: 409,
  PASSKEY_LIMIT: 409,
  LAST_PASSKEY: 409,
  PASSKEY_REQUIRED: 401,
  PASSKEY_ENROLLMENT_REQUIRED: 403,
  PASSKEY_SESSION_REQUIRED: 403,
  PASSKEY_VERIFICATION_FAILED: 400,
  VERSION_CONFLICT: 409,
  INVALID_ARGUMENT: 422,
  METADATA_TOO_LARGE: 422,
  UNSUPPORTED_CAPABILITY: 422,
  UNKNOWN_ADAPTER: 422,
  COLLECTION_IN_PROGRESS: 409,
  SHUTTING_DOWN: 503,
  QUEUE_FULL: 429,
  COLLECTOR_UNAVAILABLE: 503,
};
