import type { SchemaObjectKind } from "./domain/types";
import type { ConnectionSpec, Credentials } from "./ports/databaseAdapter";

/** Stable machine-readable codes; routes map these to HTTP status, never the message text. */
export type GptdbaErrorCode =
  | "UNSUPPORTED_CAPABILITY"
  | "OPERATION_TIMEOUT"
  | "OPERATION_CANCELLED"
  | "CONNECTION_FAILED"
  | "QUERY_FAILED"
  | "PERMISSION_DENIED"
  | "UNKNOWN_ADAPTER"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "INVALID_ARGUMENT"
  | "FORBIDDEN"
  | "UNAUTHENTICATED"
  | "CONFLICT"
  | "IN_USE"
  | "TOKEN_LIMIT"
  | "PASSKEY_LIMIT"
  | "LAST_PASSKEY"
  | "PASSKEY_REQUIRED"
  | "PASSKEY_ENROLLMENT_REQUIRED"
  | "PASSKEY_SESSION_REQUIRED"
  | "PASSKEY_VERIFICATION_FAILED"
  | "COLLECTION_IN_PROGRESS"
  | "SHUTTING_DOWN"
  | "QUEUE_FULL"
  | "COLLECTOR_UNAVAILABLE"
  | "SECRET_VAULT_ERROR"
  | "EMBEDDING_FAILED"
  | "CLASSIFICATION_FAILED"
  | "METADATA_TOO_LARGE";

export abstract class GptdbaError extends Error {
  abstract readonly code: GptdbaErrorCode;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }

  /** Public view: the code, the (fixed) message and the enumerable fields. Diagnostics are never part of it. */
  toJSON(): Record<string, unknown> {
    return { ...(this as unknown as Record<string, unknown>), code: this.code, message: this.message };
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

/** What the failed operation was doing; the UI picks its wording from this. */
export type ErrorOperation = "source" | "preview" | "collect" | "connect";
/** @deprecated alias kept for readability at permission call sites. */
export type PermissionOperation = ErrorOperation;

/** The object a request targeted, taken from the REQUEST (never parsed out of a driver message). */
export interface ObjectRef {
  schemaName: string;
  objectName: string;
  objectKind: SchemaObjectKind;
  signature?: string[];
}

/** What to mask in retained diagnostics: secrets, plus data that identifies the account or the server. */
export interface RedactionContext {
  secrets?: readonly string[];
  hosts?: readonly string[];
  usernames?: readonly string[];
}
/** A bare string list means `secrets` (the original form). */
export type Redaction = readonly string[] | RedactionContext;

/** Redaction for one connection attempt: password, host and account name are all masked in diagnostics. */
export function redactionFor(spec: Pick<ConnectionSpec, "host">, credentials: Pick<Credentials, "username" | "password">): RedactionContext {
  return { secrets: [credentials.password], hosts: [spec.host], usernames: [credentials.username] };
}

function normalizeRedaction(redaction: Redaction | undefined): RedactionContext {
  if (redaction === undefined) return {};
  return Array.isArray(redaction) ? { secrets: redaction as readonly string[] } : (redaction as RedactionContext);
}

const diagnostics = new WeakMap<object, string>();

/**
 * Redacted driver text of a typed error, for SERVER LOGS ONLY. It lives outside the error object, so `inspect`
 * (even with showHidden), JSON, structuredClone and logger serializers never see it. Do not put it in API responses.
 */
export function getDiagnostic(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? diagnostics.get(error) : undefined;
}

function retainDiagnostic(error: object, cause: unknown, redaction: Redaction | undefined): void {
  const text = redactDiagnostic(describeCause(cause), normalizeRedaction(redaction));
  if (text) {
    diagnostics.set(error, text);
  }
}

function replaceLiteral(text: string, values: readonly string[] | undefined): string {
  let result = text;
  for (const value of [...(values ?? [])].filter((candidate) => candidate.length > 0).sort((a, b) => b.length - a.length)) {
    result = result.split(value).join(MASK);
  }
  return result;
}

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const IPV6 = /(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|(?:[0-9a-f]{1,4}:){1,7}:|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}/gi;
const QUOTED_ACCOUNT = /(['"`])[^'"`\s]*\1@(['"`])[^'"`\s]*\2/g;

/** sanitizeErrorMessage plus masking of `'user'@'host'`, IPv4/IPv6 addresses, and the given hosts and usernames. */
export function redactDiagnostic(message: string, redaction: RedactionContext = {}): string {
  let result = sanitizeErrorMessage(message, redaction.secrets ?? []);
  result = result.replace(QUOTED_ACCOUNT, `'${MASK}'@'${MASK}'`);
  result = replaceLiteral(result, redaction.hosts);
  result = replaceLiteral(result, redaction.usernames);
  return result.replace(IPV6, MASK).replace(IPV4, MASK);
}

function causeCodeOf(cause: unknown, redaction: Redaction | undefined): string | undefined {
  const code = driverErrorCode(cause);
  return code === undefined ? undefined : redactDiagnostic(code, normalizeRedaction(redaction));
}

export const CONNECTION_FAILED_KEY = "errors.connectionFailed";
export const AUTHENTICATION_FAILED_KEY = "errors.authenticationFailed";
export const QUERY_FAILED_KEY = "errors.queryFailed";
export const PERMISSION_DENIED_MESSAGE = "The database account does not have permission to perform this operation.";
export const PERMISSION_DENIED_MESSAGE_KEY = "errors.permissionDenied";

/**
 * Connecting to (or authenticating against) a source database failed.
 * `message` is fixed public text: driver text routinely echoes account names, client IPs and hosts, so it is never
 * copied into the message, stack, JSON or `cause`. The redacted driver text is available to server logs through
 * `getDiagnostic(error)`; only the driver's own error code survives, as `causeCode`.
 */
export class ConnectionFailedError extends GptdbaError {
  readonly code = "CONNECTION_FAILED" as const;
  readonly messageKey: string;
  /** Driver error code such as ECONNREFUSED, when the driver exposed one. */
  readonly causeCode?: string;
  readonly operation?: ErrorOperation;

  constructor(
    readonly adapterId: string,
    cause?: unknown,
    redaction?: Redaction,
    extra: { operation?: ErrorOperation; authentication?: boolean } = {},
  ) {
    super(extra.authentication ? `Authentication to ${adapterId} failed` : `Connection to ${adapterId} failed`);
    this.messageKey = extra.authentication ? AUTHENTICATION_FAILED_KEY : CONNECTION_FAILED_KEY;
    if (extra.operation) {
      this.operation = extra.operation;
    }
    const causeCode = causeCodeOf(cause, redaction);
    if (causeCode !== undefined) {
      this.causeCode = causeCode;
    }
    retainDiagnostic(this, cause, redaction);
  }
}

/** A statement against a source database failed after connecting. Same disclosure rules as ConnectionFailedError. */
export class QueryFailedError extends GptdbaError {
  readonly code = "QUERY_FAILED" as const;
  readonly messageKey = QUERY_FAILED_KEY;
  readonly causeCode?: string;
  readonly operation?: ErrorOperation;

  constructor(
    readonly adapterId: string,
    cause?: unknown,
    redaction?: Redaction,
    extra: { operation?: ErrorOperation } = {},
  ) {
    super(`Query on ${adapterId} failed`);
    if (extra.operation) {
      this.operation = extra.operation;
    }
    const causeCode = causeCodeOf(cause, redaction);
    if (causeCode !== undefined) {
      this.causeCode = causeCode;
    }
    retainDiagnostic(this, cause, redaction);
  }
}

/**
 * The source database refused an operation for lack of privileges (GPTWEB-36). `message` is a fixed constant; the
 * redacted driver text is only reachable through `getDiagnostic(error)` (server logs only).
 */
export class PermissionDeniedError extends GptdbaError {
  readonly code = "PERMISSION_DENIED" as const;
  readonly messageKey = PERMISSION_DENIED_MESSAGE_KEY;
  readonly objectRef?: ObjectRef;
  /** Driver error code (ER_TABLEACCESS_DENIED_ERROR, 42501, ORA-01031), when the driver exposed one. */
  readonly causeCode?: string;
  /** The code cannot distinguish "no privilege" from "does not exist" (Oracle ORA-31603): the object may be absent. */
  readonly mayBeMissing?: boolean;

  constructor(
    readonly adapterId: string,
    readonly operation: ErrorOperation,
    options: {
      objectRef?: ObjectRef;
      cause?: unknown;
      /** Shorthand for `redaction.secrets`. */
      secrets?: readonly string[];
      redaction?: Redaction;
      causeCode?: string;
      mayBeMissing?: boolean;
    } = {},
  ) {
    super(PERMISSION_DENIED_MESSAGE);
    const redaction = options.redaction ?? options.secrets;
    if (options.objectRef) {
      this.objectRef = options.objectRef;
    }
    const causeCode = options.causeCode ?? causeCodeOf(options.cause, redaction);
    if (causeCode !== undefined) {
      this.causeCode = redactDiagnostic(causeCode, normalizeRedaction(redaction));
    }
    if (options.mayBeMissing) {
      this.mayBeMissing = true;
    }
    retainDiagnostic(this, options.cause, redaction);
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

/** A collection is too big to compare in memory (GPTWEB-23 §2). */
export class MetadataTooLargeError extends GptdbaError {
  readonly code = "METADATA_TOO_LARGE" as const;
  constructor(readonly limit: number) {
    super(`Schema is too large to compare (more than ${limit} columns)`);
  }
}

export class InvalidArgumentError extends GptdbaError {
  readonly code = "INVALID_ARGUMENT" as const;
  constructor(message: string) {
    super(message);
  }
}

/** The caller is signed in but lacks the connection-level right (GPTWEB-6). Not the same as DB-level PERMISSION_DENIED. */
export class ForbiddenError extends GptdbaError {
  readonly code = "FORBIDDEN" as const;
  constructor(
    readonly required?: string,
    message = "You do not have permission to perform this action",
  ) {
    super(message);
  }
}

/** No valid session. The message is fixed so it cannot hint at why. */
export class UnauthenticatedError extends GptdbaError {
  readonly code = "UNAUTHENTICATED" as const;
  constructor(message = "Authentication required") {
    super(message);
  }
}

/** The request clashes with existing state (duplicate login, duplicate active connection name). */
export class ConflictError extends GptdbaError {
  readonly code = "CONFLICT" as const;
  constructor(message: string) {
    super(message);
  }
}

/** The item is still referenced (a glossary word used by a term) and cannot be deleted (GPTWEB-28). */
export class InUseError extends GptdbaError {
  readonly code = "IN_USE" as const;
  constructor(
    readonly resource: string,
    readonly usedBy: string[],
  ) {
    super(`${resource} is still in use`);
  }
}

/** The user already holds the maximum number of active API tokens (GPTWEB-26). */
export class TokenLimitError extends GptdbaError {
  readonly code = "TOKEN_LIMIT" as const;
  constructor(readonly limit: number) {
    super(`Too many active API tokens (maximum ${limit}). Revoke one first.`);
  }
}

/** A collection is already pending/running for the connection (one active run per connection). */
/** The user already holds the maximum number of passkeys (GPTWEB-38). */
export class PasskeyLimitError extends GptdbaError {
  readonly code = "PASSKEY_LIMIT" as const;
  constructor(readonly limit: number) {
    super(`Too many passkeys (maximum ${limit}). Remove one first.`);
  }
}

/** The last passkey of an account cannot be removed by its owner: the account would be locked out (GPTWEB-38). */
export class LastPasskeyError extends GptdbaError {
  readonly code = "LAST_PASSKEY" as const;
  constructor() {
    super("The last passkey cannot be removed");
  }
}

/** Password login of an account that has a passkey. Only ever raised after the password was verified (GPTWEB-38). */
export class PasskeyRequiredError extends GptdbaError {
  readonly code = "PASSKEY_REQUIRED" as const;
  constructor() {
    super("This account can only sign in with a passkey");
  }
}

/** The session came from a password login of a user without a passkey: only passkey enrollment is allowed (GPTWEB-38). */
export class PasskeyEnrollmentRequiredError extends GptdbaError {
  readonly code = "PASSKEY_ENROLLMENT_REQUIRED" as const;
  constructor() {
    super("Register a passkey first");
  }
}

/** The action needs a session that was created with a passkey (GPTWEB-38). */
export class PasskeySessionRequiredError extends GptdbaError {
  readonly code = "PASSKEY_SESSION_REQUIRED" as const;
  constructor() {
    super("Sign in with a passkey to do this");
  }
}

/** A registration response that did not verify (bad origin, RP ID, challenge, user verification, ...). Fixed text on purpose. */
export class PasskeyVerificationError extends GptdbaError {
  readonly code = "PASSKEY_VERIFICATION_FAILED" as const;
  constructor() {
    super("Passkey could not be verified");
  }
}

export class CollectionInProgressError extends GptdbaError {
  readonly code = "COLLECTION_IN_PROGRESS" as const;
  constructor(readonly collectionId?: string) {
    super("A collection is already running for this connection");
  }
}

/** Too many collections are waiting (globally, or for this requester). Retry later. */
export class QueueFullError extends GptdbaError {
  readonly code = "QUEUE_FULL" as const;
  constructor(readonly scope: "global" | "user") {
    super("Too many collections are queued; try again later");
  }
}

/** This server instance is not the collection runner (another instance holds the collector lease). */
export class CollectorUnavailableError extends GptdbaError {
  readonly code = "COLLECTOR_UNAVAILABLE" as const;
  constructor() {
    super("This server instance is not running collections right now");
  }
}

/** The server is stopping and accepts no new work. */
export class ShuttingDownError extends GptdbaError {
  readonly code = "SHUTTING_DOWN" as const;
  constructor() {
    super("The server is shutting down");
  }
}

/** Why an embedding call failed; `AUTHENTICATION_FAILED` and `INVALID_REQUEST` are not worth retrying. */
export type EmbeddingFailureReason = "AUTHENTICATION_FAILED" | "RATE_LIMITED" | "TIMEOUT" | "UNAVAILABLE" | "INVALID_REQUEST" | "BAD_RESPONSE";

/**
 * The embedding provider could not serve a request (GPTWEB-18). The message is fixed text: it never carries the
 * provider's response, the API key or the input texts.
 */
export class EmbeddingFailedError extends GptdbaError {
  readonly code = "EMBEDDING_FAILED" as const;
  /** Worth another attempt later (a transient condition). Authentication, request and configuration errors are not. */
  readonly retryable: boolean;
  /** The provider's `Retry-After`, in milliseconds, when it sent one. */
  readonly retryAfterMs?: number;
  constructor(
    readonly reason: EmbeddingFailureReason,
    options: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(`Embedding provider failed: ${reason}`);
    this.retryable = options.retryable ?? (reason !== "AUTHENTICATION_FAILED" && reason !== "INVALID_REQUEST");
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

/** Why a classification call failed; `AUTHENTICATION_FAILED`, `INVALID_REQUEST` and `INVALID_OUTPUT` are not worth retrying. */
export type ClassificationFailureReason = "AUTHENTICATION_FAILED" | "RATE_LIMITED" | "TIMEOUT" | "UNAVAILABLE" | "INVALID_REQUEST" | "BAD_RESPONSE" | "INVALID_OUTPUT";

/**
 * The classification provider could not serve a request (GPTWEB-33). The message is fixed text: it never carries the
 * provider's response, the API key, the prompt or the model output.
 */
export class ClassificationFailedError extends GptdbaError {
  readonly code = "CLASSIFICATION_FAILED" as const;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  /** Tokens the provider billed for a response that was rejected afterwards (truncated, refused, invalid): they still count against budgets. */
  readonly usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  constructor(
    readonly reason: ClassificationFailureReason,
    options: { retryable?: boolean; retryAfterMs?: number; usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number } } = {},
  ) {
    super(`Classification provider failed: ${reason}`);
    this.retryable = options.retryable ?? (reason !== "AUTHENTICATION_FAILED" && reason !== "INVALID_REQUEST" && reason !== "INVALID_OUTPUT");
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
    if (options.usage !== undefined) {
      this.usage = options.usage;
    }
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

/**
 * Per-adapter knowledge of which driver codes mean what. Each adapter owns and exports its rules; core only applies
 * them, so a new database needs no change here (GPTWEB-20).
 */
export interface DriverErrorRules {
  /** Codes meaning "authenticated, but not allowed". */
  permission: readonly string[];
  /** Permission codes that cannot tell "no privilege" from "does not exist"; the error gets `mayBeMissing`. */
  ambiguous?: readonly string[];
  /** Codes meaning wrong credentials. */
  auth: readonly string[];
  /** Codes meaning the object does not exist (NOT_FOUND). Leave empty where "missing" and "hidden" are indistinguishable. */
  notFound?: readonly string[];
  /** Reads rule keys out of a driver error. `display` is the code exposed as `causeCode`. Default: `error.code`. */
  extract?(error: unknown): { keys: readonly string[]; display?: string };
}

/** Default extractor: the driver's string `code`. */
export function extractErrorCode(error: unknown): { keys: readonly string[]; display?: string } {
  const code = driverErrorCode(error);
  return { keys: code === undefined ? [] : [code], display: code };
}

function driverErrorCode(cause: unknown): string | undefined {
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

export interface ClassifyDriverErrorOptions {
  adapterId: string;
  /** The adapter's rules. Without them every failure is a plain connection/query failure. */
  rules?: DriverErrorRules;
  operation: ErrorOperation;
  /** From the request; shown to the user and never parsed from the driver message. */
  objectRef?: ObjectRef;
  /** What to mask in the retained diagnostic. A bare list means secrets. */
  redaction?: Redaction;
  /** "connect": a failure while opening the session (default "query"). */
  phase?: "connect" | "query";
}

/**
 * One place that turns a driver failure into a typed error, so every adapter classifies consistently:
 * insufficient privilege -> PermissionDeniedError; wrong credentials -> ConnectionFailedError (authentication);
 * missing object -> NotFoundError; anything else -> ConnectionFailedError while connecting, QueryFailedError after.
 */
export function classifyDriverError(cause: unknown, options: ClassifyDriverErrorOptions): GptdbaError {
  const { adapterId, rules, operation, objectRef, redaction, phase = "query" } = options;
  if (isGptdbaError(cause)) {
    return cause;
  }
  const { keys, display } = rules ? (rules.extract ?? extractErrorCode)(cause) : { keys: [] as readonly string[], display: undefined };
  const matches = (list: readonly string[] | undefined) => keys.some((key) => list?.includes(key));
  if (matches(rules?.permission)) {
    return new PermissionDeniedError(adapterId, operation, {
      objectRef,
      cause,
      redaction,
      causeCode: display ?? keys[0],
      mayBeMissing: matches(rules?.ambiguous),
    });
  }
  if (matches(rules?.auth)) {
    return new ConnectionFailedError(adapterId, cause, redaction, { operation, authentication: true });
  }
  if (matches(rules?.notFound)) {
    const error = new NotFoundError("Schema object", objectRef ? `${objectRef.schemaName}.${objectRef.objectName}` : undefined);
    retainDiagnostic(error, cause, redaction);
    return error;
  }
  return phase === "connect"
    ? new ConnectionFailedError(adapterId, cause, redaction, { operation })
    : new QueryFailedError(adapterId, cause, redaction, { operation });
}

/** The ObjectRef of a data-preview request (previews target a relation; the request does not say table or view). */
export function previewObjectRef(request: { schemaName: string; tableName: string }): ObjectRef {
  return { schemaName: request.schemaName, objectName: request.tableName, objectKind: "table" };
}

/** Maps an adapter method name (withConnection's `operation`) onto the user-facing operation. */
export function permissionOperationFor(method: string): ErrorOperation {
  switch (method) {
    case "getObjectSource":
      return "source";
    case "previewData":
      return "preview";
    case "collect":
      return "collect";
    default:
      return "connect";
  }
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
