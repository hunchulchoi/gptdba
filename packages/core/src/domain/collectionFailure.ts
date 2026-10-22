import {
  AUTHENTICATION_FAILED_KEY,
  ConnectionFailedError,
  PermissionDeniedError,
  isGptdbaError,
} from "../errors";

export interface CollectionFailureInfo {
  /** Stable, safe code stored on the collection and shown in the UI. */
  code: string;
  /** Fixed text per code. Never derived from the error's message, which may carry driver text. */
  message: string;
}

const MESSAGES: Record<string, string> = {
  PERMISSION_DENIED: "The database account does not have permission to read the metadata.",
  AUTHENTICATION_FAILED: "The database rejected the stored credentials.",
  CONNECTION_FAILED: "Could not connect to the database.",
  TIMEOUT: "The collection timed out.",
  CANCELLED: "The collection was cancelled.",
  SHUTDOWN: "The collection was interrupted by a server shutdown.",
  QUERY_FAILED: "A query on the source database failed.",
  UNSUPPORTED_CAPABILITY: "The database adapter does not support this operation.",
  UNKNOWN_ADAPTER: "No database adapter is available for this connection.",
  NOT_FOUND: "The connection no longer exists.",
  SECRET_UNAVAILABLE: "The stored credentials could not be opened.",
  INVALID_EXCLUSIONS: "The exclusion rules of this connection are invalid.",
  SAVE_FAILED: "The collected metadata could not be saved.",
  FORBIDDEN: "The requesting user no longer has permission to collect on this connection.",
  METADATA_TOO_LARGE: "The collected metadata is too large to store.",
  ABANDONED: "Collection did not finish and was abandoned",
  INTERNAL_ERROR: "The collection failed unexpectedly.",
};

export function collectionFailure(code: keyof typeof MESSAGES | string): CollectionFailureInfo {
  return { code, message: MESSAGES[code] ?? MESSAGES.INTERNAL_ERROR };
}

/**
 * Maps any failure of a collection run onto one of the safe codes (GPTWEB-36): permission, authentication, connection,
 * timeout, query. Cancellation by a user or a shutdown is decided by the runner, which knows why it aborted.
 */
export function classifyCollectionFailure(error: unknown): CollectionFailureInfo {
  if (error instanceof PermissionDeniedError) {
    return collectionFailure("PERMISSION_DENIED");
  }
  if (error instanceof ConnectionFailedError) {
    return collectionFailure(error.messageKey === AUTHENTICATION_FAILED_KEY ? "AUTHENTICATION_FAILED" : "CONNECTION_FAILED");
  }
  if (isGptdbaError(error)) {
    switch (error.code) {
      case "OPERATION_TIMEOUT":
        return collectionFailure("TIMEOUT");
      case "OPERATION_CANCELLED":
        return collectionFailure("CANCELLED");
      case "QUERY_FAILED":
        return collectionFailure("QUERY_FAILED");
      case "UNSUPPORTED_CAPABILITY":
        return collectionFailure("UNSUPPORTED_CAPABILITY");
      case "UNKNOWN_ADAPTER":
        return collectionFailure("UNKNOWN_ADAPTER");
      case "NOT_FOUND":
        return collectionFailure("NOT_FOUND");
      case "SECRET_VAULT_ERROR":
        return collectionFailure("SECRET_UNAVAILABLE");
      case "VERSION_CONFLICT":
      case "CONFLICT":
        return collectionFailure("SAVE_FAILED");
      default:
        break;
    }
  }
  return collectionFailure("INTERNAL_ERROR");
}
