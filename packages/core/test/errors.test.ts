import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  ConnectionFailedError,
  GptdbaError,
  NotFoundError,
  OperationCancelledError,
  OperationTimeoutError,
  PermissionDeniedError,
  QueryFailedError,
  getDiagnostic,
  UnknownAdapterError,
  UnsupportedCapabilityError,
  VersionConflictError,
  sanitizeErrorMessage,
  withOperationContext,
} from "../src/errors";

describe("typed errors", () => {
  it("carry stable codes and are GptdbaErrors", () => {
    const errors: [GptdbaError, string][] = [
      [new UnsupportedCapabilityError("postgres", "package source"), "UNSUPPORTED_CAPABILITY"],
      [new OperationTimeoutError("collect", 10), "OPERATION_TIMEOUT"],
      [new OperationCancelledError("collect"), "OPERATION_CANCELLED"],
      [new ConnectionFailedError("oracle"), "CONNECTION_FAILED"],
      [new QueryFailedError("postgres"), "QUERY_FAILED"],
      [new UnknownAdapterError("mysql"), "UNKNOWN_ADAPTER"],
      [new NotFoundError("Collection", "c1"), "NOT_FOUND"],
      [new VersionConflictError("overlay", 1, 2), "VERSION_CONFLICT"],
    ];
    for (const [error, code] of errors) {
      expect(error).toBeInstanceOf(GptdbaError);
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe(code);
      expect(error.name).toBe(error.constructor.name);
    }
  });
});

describe("ConnectionFailedError sanitization", () => {
  it("masks the password, URL credentials and drops the driver error object", () => {
    const driverError = Object.assign(new Error('password authentication failed for "app" with s3cr3t via postgres://app:s3cr3t@db:5432/x'), {
      code: "28P01",
      config: { password: "s3cr3t" },
    });
    const error = new ConnectionFailedError("postgres", driverError, ["s3cr3t"]);

    expect(error.message).not.toContain("s3cr3t");
    expect(error.message).not.toContain("app");
    expect(error.messageKey).toBe("errors.connectionFailed");
    expect(getDiagnostic(error)).toContain("postgres://app:***@db:5432/x");
    expect(error.causeCode).toBe("28P01");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("s3cr3t");
  });

  it("does not mask when no secret is empty-string safe", () => {
    expect(sanitizeErrorMessage("plain message", [""])).toBe("plain message");
  });
});

describe("QueryFailedError sanitization", () => {
  it("masks secrets, keeps only the driver error code and drops the driver error object", () => {
    const driverError = Object.assign(new Error("relation missing; connection postgres://app:s3cr3t@db/x password=s3cr3t"), {
      code: "42P01",
      detail: "s3cr3t",
    });
    const error = new QueryFailedError("postgres", driverError, ["s3cr3t"]);

    expect(error.message).not.toContain("s3cr3t");
    expect(error.causeCode).toBe("42P01");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("s3cr3t");
  });
});

describe("driver text never escapes typed errors (GPTWEB-36 review)", () => {
  const DRIVER = "Access denied for user 'oksung-demo'@'192.168.96.1' on db.internal.local ([fe80::1]) host ::1 (using password: s3cr3t)";
  const redaction = { secrets: ["s3cr3t"], hosts: ["db.internal.local"], usernames: ["oksung-demo"] };
  const LEAK = /oksung|192\.168|db\.internal|fe80|s3cr3t|Access denied|::1/;
  const make = (): [string, Error][] => {
    const cause = Object.assign(new Error(DRIVER), { errno: 1045, code: "ER_ACCESS_DENIED_ERROR" });
    return [
      ["ConnectionFailedError", new ConnectionFailedError("mariadb", cause, redaction)],
      ["QueryFailedError", new QueryFailedError("mariadb", cause, redaction)],
      ["PermissionDeniedError", new PermissionDeniedError("mariadb", "source", { cause, secrets: redaction.secrets, redaction })],
    ];
  };

  it.each(make().map(([name, error]) => [name, error] as const))("%s: no view of the error exposes the driver text", (_name, error) => {
    const views = [
      error.message,
      String(error.stack),
      inspect(error, { showHidden: true, depth: 6 }),
      JSON.stringify(error),
      JSON.stringify({ ...error }),
      JSON.stringify(structuredClone(error)),
      JSON.stringify((error as unknown as { toJSON?: () => unknown }).toJSON?.() ?? {}),
    ];
    for (const view of views) {
      expect(view).not.toMatch(LEAK);
    }
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it.each(make().map(([name, error]) => [name, error] as const))("%s: getDiagnostic keeps redacted text for server logs", (_name, error) => {
    const diagnostic = getDiagnostic(error) ?? "";
    expect(diagnostic.length).toBeGreaterThan(0);
    expect(diagnostic).not.toMatch(/oksung|192\.168|db\.internal|fe80|s3cr3t|::1/);
    expect(diagnostic).toContain("***");
  });

  it("auth failures use their own public message key", () => {
    const error = new ConnectionFailedError("mariadb", new Error(DRIVER), redaction, { authentication: true });
    expect(error.messageKey).toBe("errors.authenticationFailed");
    expect(error.message).not.toMatch(LEAK);
  });
});

describe("sanitizeErrorMessage encodings", () => {
  it("masks URL-encoded secrets and password query params", () => {
    const out = sanitizeErrorMessage("connect postgres://h/db?user=a&password=p%40ss&sslmode=x failed", ["p@ss"]);
    expect(out).not.toContain("p%40ss");
    expect(out).toContain("sslmode=x");
    expect(sanitizeErrorMessage("jdbc:x://h/db?PWD=hunter2&a=1")).toBe("jdbc:x://h/db?PWD=***&a=1");
  });

  it("masks encoded and decoded variants of a secret", () => {
    expect(sanitizeErrorMessage("x p%40ss y", ["p@ss"])).not.toContain("p%40ss");
    expect(sanitizeErrorMessage("x p@ss y", ["p%40ss"])).not.toContain("p@ss");
    expect(sanitizeErrorMessage("x a+b%26c y", ["a b&c"])).not.toContain("a+b%26c");
    expect(sanitizeErrorMessage("x a%20b y", ["a b"])).not.toContain("a%20b");
  });

  it("masks scheme-less user:pass@host userinfo", () => {
    expect(sanitizeErrorMessage("cannot reach app:s3cr3t@db:5432")).toBe("cannot reach app:***@db:5432");
  });
});

describe("withOperationContext", () => {
  it("rejects with the typed interruption even when an abort listener rejects the work synchronously", async () => {
    const controller = new AbortController();
    const result = withOperationContext({ signal: controller.signal }, (signal) =>
      new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("raw driver abort")))),
    );
    controller.abort();
    await expect(result).rejects.toBeInstanceOf(OperationCancelledError);
  });

  it("rejects with OperationTimeoutError even when an abort listener rejects the work synchronously", async () => {
    const result = withOperationContext({ timeoutMs: 5 }, (signal) =>
      new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("raw driver abort")))),
    );
    await expect(result).rejects.toBeInstanceOf(OperationTimeoutError);
  });

  it("passes results and errors through untouched", async () => {
    await expect(withOperationContext(undefined, async () => 42)).resolves.toBe(42);
    const boom = new Error("boom");
    await expect(withOperationContext({ timeoutMs: 1000 }, async () => Promise.reject(boom))).rejects.toBe(boom);
  });

  it("times out even when the work never settles, and aborts the work's signal", async () => {
    let seen: AbortSignal | undefined;
    const result = withOperationContext(
      { timeoutMs: 20 },
      (signal) => {
        seen = signal;
        return new Promise<never>(() => undefined);
      },
      "collect",
    );

    await expect(result).rejects.toMatchObject({ code: "OPERATION_TIMEOUT", operation: "collect", timeoutMs: 20 });
    expect(seen?.aborted).toBe(true);
  });

  it("rejects immediately when already aborted, without starting the work", async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 1);

    await expect(withOperationContext({ signal: controller.signal }, work)).rejects.toBeInstanceOf(OperationCancelledError);
    expect(work).not.toHaveBeenCalled();
  });

  it("cancels mid-flight and aborts the work's signal", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const result = withOperationContext({ signal: controller.signal }, (signal) => {
      seen = signal;
      return new Promise<never>(() => undefined);
    });
    controller.abort();

    await expect(result).rejects.toBeInstanceOf(OperationCancelledError);
    expect(seen?.aborted).toBe(true);
  });

  it("treats no or non-positive timeout as unlimited and cleans up listeners and timers", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");

    await expect(withOperationContext({ signal: controller.signal, timeoutMs: 0 }, async () => "ok")).resolves.toBe("ok");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("does not leak an unhandled rejection when work fails after the timeout", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await expect(
        withOperationContext({ timeoutMs: 5 }, () => new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("late")), 30))),
      ).rejects.toBeInstanceOf(OperationTimeoutError);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
