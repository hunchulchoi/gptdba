/** Stable machine-readable codes; routes map these to HTTP status, never the message text. */
export type GptdbaErrorCode =
  | "UNSUPPORTED_CAPABILITY"
  | "OPERATION_TIMEOUT"
  | "OPERATION_CANCELLED"
  | "CONNECTION_FAILED"
  | "QUERY_FAILED"
  | "UNKNOWN_ADAPTER"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "INVALID_ARGUMENT";

export abstract class GptdbaError extends Error {
  abstract readonly code: GptdbaErrorCode;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export function isGptdbaError(value: unknown): value is GptdbaError {
  return value instanceof GptdbaError;
}

/** A port was asked for something its declared capabilities exclude (e.g. DDL of a trigger, semantic search). */
export class UnsupportedCapabilityError extends GptdbaError {
  readonly code = "UNSUPPORTED_CAPABILITY" as const;
  constructor(
    readonly provider: string,
    readonly capability: string,
  ) {
    super(`${provider} does not support ${capability}`);
  }
}

export class OperationTimeoutError extends GptdbaError {
  readonly code = "OPERATION_TIMEOUT" as const;
  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`${operation} timed out after ${timeoutMs}ms`);
  }
}

export class OperationCancelledError extends GptdbaError {
  readonly code = "OPERATION_CANCELLED" as const;
  constructor(readonly operation: string) {
    super(`${operation} was cancelled`);
  }
}

/**
 * Connecting to (or authenticating against) a source database failed.
 * The message is sanitized: known secrets and URL credentials are masked, and the driver error object is not retained.
 */
export class ConnectionFailedError extends GptdbaError {
  readonly code = "CONNECTION_FAILED" as const;
  /** Driver error code such as ECONNREFUSED, when the driver exposed one. */
  readonly causeCode?: string;

  constructor(
    readonly adapterId: string,
    cause?: unknown,
    secrets: readonly string[] = [],
  ) {
    const detail = sanitizeErrorMessage(describeCause(cause), secrets);
    super(detail ? `Connection to ${adapterId} failed: ${detail}` : `Connection to ${adapterId} failed`);
    const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
    if (typeof code === "string") {
      this.causeCode = code;
    }
  }
}

/**
 * A statement against a source database failed after connecting. Same sanitizing rules as ConnectionFailedError:
 * the message is masked and the driver error object is dropped; only the driver's own error code (SQLSTATE, ORA-xxxxx)
 * survives, as `causeCode`.
 */
export class QueryFailedError extends GptdbaError {
  readonly code = "QUERY_FAILED" as const;
  readonly causeCode?: string;

  constructor(
    readonly adapterId: string,
    cause?: unknown,
    secrets: readonly string[] = [],
  ) {
    const detail = sanitizeErrorMessage(describeCause(cause), secrets);
    super(detail ? `Query on ${adapterId} failed: ${detail}` : `Query on ${adapterId} failed`);
    const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
    if (typeof code === "string") {
      this.causeCode = sanitizeErrorMessage(code, secrets);
    }
  }
}

export class UnknownAdapterError extends GptdbaError {
  readonly code = "UNKNOWN_ADAPTER" as const;
  constructor(readonly adapterId: string) {
    super(`No database adapter registered with id "${adapterId}"`);
  }
}

export class NotFoundError extends GptdbaError {
  readonly code = "NOT_FOUND" as const;
  constructor(
    readonly resource: string,
    readonly resourceId?: string,
  ) {
    super(resourceId === undefined ? `${resource} not found` : `${resource} "${resourceId}" not found`);
  }
}

/** Optimistic-concurrency failure (stale overlay version, duplicate collection id). */
export class VersionConflictError extends GptdbaError {
  readonly code = "VERSION_CONFLICT" as const;
  constructor(
    readonly resource: string,
    readonly expected: number | string | null,
    readonly actual: number | string | null,
  ) {
    super(`${resource} version conflict: expected ${String(expected)}, found ${String(actual)}`);
  }
}

export class InvalidArgumentError extends GptdbaError {
  readonly code = "INVALID_ARGUMENT" as const;
  constructor(message: string) {
    super(message);
  }
}

const MASK = "***";

/** Secret spellings a driver or URL parser might echo: raw, percent-encoded, form-encoded and decoded. */
function secretVariants(secret: string): string[] {
  const variants = new Set<string>([secret]);
  const add = (build: () => string) => {
    try {
      variants.add(build());
    } catch {
      // malformed escape sequence: that variant simply does not exist
    }
  };
  add(() => encodeURIComponent(secret));
  add(() => encodeURI(secret));
  add(() => decodeURIComponent(secret));
  add(() => encodeURIComponent(secret).replace(/%20/g, "+"));
  add(() => secret.replace(/ /g, "+"));
  add(() => encodeURIComponent(secret).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`));
  return [...variants].filter((variant) => variant.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * Masks known secret values (raw and URL-encoded), `password=`/`pwd=` parameters and `user:password@` userinfo, with
 * or without a scheme. Never rely on drivers to omit them.
 */
export function sanitizeErrorMessage(message: string, secrets: readonly string[] = []): string {
  let result = message;
  for (const secret of secrets) {
    for (const variant of secretVariants(secret)) {
      result = result.split(variant).join(MASK);
    }
  }
  result = result.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s@/]*@/gi, `$1:${MASK}@`);
  result = result.replace(/((?:^|[\s"'(])[^\s:/@"'()=?&]+):(?!\*\*\*@)[^\s@/"']+@(?=[\w.[-])/g, `$1:${MASK}@`);
  result = result.replace(/\b(password|passwd|pwd)=("[^"]*"|'[^']*'|[^&\s;,"')]*)/gi, `$1=${MASK}`);
  return result;
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return typeof cause === "string" ? cause : "";
}

export interface OperationContext {
  /** Caller cancellation (client disconnect, shutdown). */
  signal?: AbortSignal;
  /** Hard deadline for the whole operation. Unset or <= 0 means no timeout. */
  timeoutMs?: number;
}

/**
 * Runs `fn` under the context's deadline and cancellation. `fn` receives a signal that fires on either, so it can
 * release driver resources; the returned promise rejects with OperationTimeoutError / OperationCancelledError as
 * soon as that happens, even if the driver itself never settles. Errors thrown by `fn` pass through unchanged.
 */
export async function withOperationContext<T>(
  ctx: OperationContext | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
  operation = "operation",
): Promise<T> {
  const external = ctx?.signal;
  if (external?.aborted) {
    throw new OperationCancelledError(operation);
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const interruption = new Promise<never>((_resolve, reject) => {
    const timeoutMs = ctx?.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        reject(new OperationTimeoutError(operation, timeoutMs));
        controller.abort();
      }, timeoutMs);
    }
    if (external) {
      onExternalAbort = () => {
        reject(new OperationCancelledError(operation));
        controller.abort();
      };
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  });

  try {
    const work = fn(controller.signal);
    // If the interruption wins, `work` may reject later; that must not become an unhandled rejection.
    work.catch(() => undefined);
    return await Promise.race([work, interruption]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (external && onExternalAbort) {
      external.removeEventListener("abort", onExternalAbort);
    }
    // `interruption` may stay pending forever; keep it from being reported if it rejected after the race.
    interruption.catch(() => undefined);
  }
}
