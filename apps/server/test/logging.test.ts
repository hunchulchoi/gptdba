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

  it("censors an Authorization header nested under any key (GPTWEB-26: personal API tokens travel in it)", () => {
    const lines: string[] = [];
    const stream = new Writable({ write(c, _e, d) { lines.push(String(c)); d(); } });
    const { stream: _ignored, ...options } = loggerOptions({ level: "info", stream }) as Record<string, unknown>;
    const log = pino(options as never, stream);
    log.info({ request: { headers: { authorization: "Bearer gptdba_pat_SECRETTOKEN1", cookie: "sid=SECRETCOOKIE2" } }, err: { config: { headers: { Authorization: "Bearer gptdba_pat_SECRETTOKEN2" } } } }, "x");
    const out = lines.join("");
    for (const secret of ["SECRETTOKEN1", "SECRETCOOKIE2", "SECRETTOKEN2"]) {
      expect(out).not.toContain(secret);
    }
  });
});
