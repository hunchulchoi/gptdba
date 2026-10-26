import { describe, expect, it } from "vitest";
import { loadPreviewConfig } from "../src/previewConfig";

describe("loadPreviewConfig (GPTWEB-14)", () => {
  it("defaults: on, 100 rows", () => {
    expect(loadPreviewConfig({})).toEqual({ enabled: true, maxRows: 100 });
    expect(loadPreviewConfig({ GPTDBA_PREVIEW_ENABLED: "", GPTDBA_PREVIEW_MAX_ROWS: "" })).toEqual({ enabled: true, maxRows: 100 });
  });
  it("reads the switch (false/off/0/no, case-insensitive) and the cap", () => {
    for (const v of ["false", "OFF", "0", "no"]) expect(loadPreviewConfig({ GPTDBA_PREVIEW_ENABLED: v }).enabled).toBe(false);
    for (const v of ["true", "on", "1", "yes"]) expect(loadPreviewConfig({ GPTDBA_PREVIEW_ENABLED: v }).enabled).toBe(true);
    expect(loadPreviewConfig({ GPTDBA_PREVIEW_MAX_ROWS: "10" }).maxRows).toBe(10);
  });
  it("a malformed value stops the start", () => {
    expect(() => loadPreviewConfig({ GPTDBA_PREVIEW_ENABLED: "maybe" })).toThrow(/GPTDBA_PREVIEW_ENABLED/);
    for (const v of ["0", "101", "-1", "1.5", "abc"]) expect(() => loadPreviewConfig({ GPTDBA_PREVIEW_MAX_ROWS: v })).toThrow(/GPTDBA_PREVIEW_MAX_ROWS/);
  });
});
