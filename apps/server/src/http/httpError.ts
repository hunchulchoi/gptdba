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
