import { describe, expect, it } from "vitest";
import {
  CollectionInProgressError,
  CollectorUnavailableError,
  ConnectionFailedError,
  GptdbaError,
  InvalidArgumentError,
  NotFoundError,
  OperationCancelledError,
  OperationTimeoutError,
  PermissionDeniedError,
  QueryFailedError,
  QueueFullError,
  SecretVaultError,
  UnknownAdapterError,
  UnsupportedCapabilityError,
  VersionConflictError,
} from "../src";
import { classifyCollectionFailure, collectionFailure } from "../src/domain/collectionFailure";

const SECRET = "s3cr3t-pw";

describe("CollectionInProgressError", () => {
  it("has its own stable code", () => {
    const error = new CollectionInProgressError("c1");
    expect(error).toBeInstanceOf(GptdbaError);
    expect(error.code).toBe("COLLECTION_IN_PROGRESS");
    expect(error.collectionId).toBe("c1");
  });
});

describe("classifyCollectionFailure (GPTWEB-36 classes)", () => {
  const cases: [string, unknown, string][] = [
    ["permission", new PermissionDeniedError("mariadb", "collect", { causeCode: "ER_DBACCESS_DENIED_ERROR" }), "PERMISSION_DENIED"],
    ["authentication", new ConnectionFailedError("postgres", Object.assign(new Error("x"), { code: "28P01" }), [SECRET], { authentication: true }), "AUTHENTICATION_FAILED"],
    ["connection", new ConnectionFailedError("postgres", Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "CONNECTION_FAILED"],
    ["timeout", new OperationTimeoutError("collect", 10), "TIMEOUT"],
    ["cancelled", new OperationCancelledError("collect"), "CANCELLED"],
    ["query", new QueryFailedError("oracle"), "QUERY_FAILED"],
    ["unsupported", new UnsupportedCapabilityError("oracle", "x"), "UNSUPPORTED_CAPABILITY"],
    ["unknown adapter", new UnknownAdapterError("nope"), "UNKNOWN_ADAPTER"],
    ["missing", new NotFoundError("Connection", "c1"), "NOT_FOUND"],
    ["vault", new SecretVaultError("corrupt", "x"), "SECRET_UNAVAILABLE"],
    ["version conflict", new VersionConflictError("x", 1, 2), "SAVE_FAILED"],
    ["invalid argument", new InvalidArgumentError(`bad value ${SECRET}`), "INTERNAL_ERROR"],
    ["plain error", new Error(`boom ${SECRET}`), "INTERNAL_ERROR"],
    ["non error", `string ${SECRET}`, "INTERNAL_ERROR"],
  ];
  it.each(cases)("%s -> %s", (_name, error, code) => {
    const failure = classifyCollectionFailure(error);
    expect(failure.code).toBe(code);
    expect(failure.message.length).toBeGreaterThan(5);
    expect(failure.message).not.toContain(SECRET);
    expect(failure.message).not.toMatch(/boom|string /);
  });

  it("uses fixed text, never the error's own message", () => {
    const first = classifyCollectionFailure(new Error("one"));
    const second = classifyCollectionFailure(new Error("two"));
    expect(first).toEqual(second);
  });
});

describe("admission errors and extra failure codes", () => {
  it("QueueFullError and CollectorUnavailableError have stable codes", () => {
    expect(new QueueFullError("user").code).toBe("QUEUE_FULL");
    expect(new CollectorUnavailableError().code).toBe("COLLECTOR_UNAVAILABLE");
    expect(new QueueFullError("global")).toBeInstanceOf(GptdbaError);
  });

  it("has fixed texts for FORBIDDEN and METADATA_TOO_LARGE", () => {
    expect(collectionFailure("FORBIDDEN")).toEqual({ code: "FORBIDDEN", message: expect.stringMatching(/permission/i) });
    expect(collectionFailure("METADATA_TOO_LARGE")).toEqual({ code: "METADATA_TOO_LARGE", message: expect.stringMatching(/too large/i) });
  });
});
