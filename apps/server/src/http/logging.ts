import type { Writable } from "node:stream";

/** Everything that can carry a credential or session token. Applied on top of the serializers below. */
export const REDACT_PATHS = [
  "password",
  "*.password",
  "body.password",
  "req.body.password",
  "headers.cookie",
  "headers.authorization",
  "req.headers.cookie",
  "req.headers.authorization",
  "res.headers['set-cookie']",
  "headers['set-cookie']",
  // Personal API tokens (GPTWEB-26) travel in Authorization: also when a header object sits one or two levels deep
  // (an error with its request config, a logged request object) or is spelled with a capital.
  "headers.Authorization",
  "*.headers.authorization",
  "*.headers.Authorization",
  "*.headers.cookie",
  "*.*.headers.authorization",
  "*.*.headers.Authorization",
  "*.*.headers.cookie",
];

/**
 * Fastify logger configuration. Requests are logged as method + path (no query string, no headers, no body),
 * and a redaction list stays on as a second line of defence for anything a handler adds to a log call.
 */
export function loggerOptions(options: { level?: string; stream?: Writable } = {}) {
  return {
    level: options.level ?? "info",
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    serializers: {
      req(request: { method?: string; url?: string; ip?: string }) {
        return { method: request.method, url: String(request.url ?? "").split("?")[0], remoteAddress: request.ip };
      },
      res(reply: { statusCode?: number }) {
        return { statusCode: reply.statusCode };
      },
    },
    ...(options.stream ? { stream: options.stream } : {}),
  };
}
