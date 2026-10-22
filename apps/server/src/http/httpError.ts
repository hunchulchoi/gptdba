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
