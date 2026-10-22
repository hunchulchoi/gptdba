import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { loggerOptions } from "../src/http/logging";

describe("loggerOptions redaction", () => {
  it("censors passwords, cookies and authorization wherever the usual shapes put them", () => {
    const lines: string[] = [];
    const stream = new Writable({ write(c, _e, d) { lines.push(String(c)); d(); } });
    const { stream: _ignored, ...options } = loggerOptions({ level: "info", stream }) as Record<string, unknown>;
    const log = pino(options as never, stream);
    log.info({ req: { headers: { cookie: "sid=SECRETCOOKIE", authorization: "Bearer SECRETBEARER" }, body: { password: "SECRETPW1" } }, headers: { cookie: "sid=SECRETCOOKIE", authorization: "Bearer SECRETBEARER" }, body: { password: "SECRETPW2" }, user: { password: "SECRETPW3" }, password: "SECRETPW4", res: { headers: { "set-cookie": "sid=SECRETSET" } } }, "x");
    const out = lines.join("");
    for (const secret of ["SECRETCOOKIE", "SECRETBEARER", "SECRETPW1", "SECRETPW2", "SECRETPW3", "SECRETPW4", "SECRETSET"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("[REDACTED]");
  });
});
