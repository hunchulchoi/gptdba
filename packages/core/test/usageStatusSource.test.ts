import { describe, expect, it } from "vitest";
import { inferUsageStatusSource, resolveCollectedTableUsage } from "../src/domain/semanticOverlay";

describe("inferUsageStatusSource", () => {
  it("returns undefined when there is no status", () => {
    expect(inferUsageStatusSource(undefined)).toBeUndefined();
    expect(inferUsageStatusSource({ note: "x" })).toBeUndefined();
  });

  it("respects an explicit source", () => {
    expect(inferUsageStatusSource({ usageStatus: "inactive", note: "row없음", usageStatusSource: "manual" })).toBe("manual");
    expect(inferUsageStatusSource({ usageStatus: "active", usageStatusSource: "auto" })).toBe("auto");
  });

  it("treats legacy inactive + exact row없음 note as auto", () => {
    expect(inferUsageStatusSource({ usageStatus: "inactive", note: "row없음" })).toBe("auto");
  });

  it("treats every other legacy status as manual", () => {
    expect(inferUsageStatusSource({ usageStatus: "inactive", note: "현재 미사용" })).toBe("manual");
    expect(inferUsageStatusSource({ usageStatus: "inactive" })).toBe("manual");
    expect(inferUsageStatusSource({ usageStatus: "active" })).toBe("manual");
    expect(inferUsageStatusSource({ usageStatus: "temporary", note: "row없음" })).toBe("manual");
  });
});

describe("resolveCollectedTableUsage", () => {
  it("marks a known 0-row table without status as auto inactive", () => {
    expect(resolveCollectedTableUsage(undefined, 0)).toEqual({ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" });
  });

  it("marks a populated table without status as auto active", () => {
    expect(resolveCollectedTableUsage(undefined, 3)).toEqual({ usageStatus: "active", usageStatusSource: "auto" });
  });

  it("leaves unknown row counts alone", () => {
    expect(resolveCollectedTableUsage(undefined, undefined)).toBeUndefined();
    expect(resolveCollectedTableUsage({ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" }, undefined)).toBeUndefined();
  });

  it("never touches manual status", () => {
    expect(resolveCollectedTableUsage({ usageStatus: "active", usageStatusSource: "manual" }, 0)).toBeUndefined();
    expect(resolveCollectedTableUsage({ usageStatus: "inactive", usageStatusSource: "manual" }, 9)).toBeUndefined();
    expect(resolveCollectedTableUsage({ usageStatus: "active" }, 0)).toBeUndefined();
  });

  it("flips auto inactive to active and clears the auto note", () => {
    expect(resolveCollectedTableUsage({ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" }, 4)).toEqual({
      usageStatus: "active",
      note: "",
      usageStatusSource: "auto",
    });
    expect(resolveCollectedTableUsage({ usageStatus: "inactive", note: "row없음" }, 4)).toEqual({
      usageStatus: "active",
      note: "",
      usageStatusSource: "auto",
    });
  });

  it("keeps a custom note when auto marking inactive or active", () => {
    expect(resolveCollectedTableUsage({ note: "메모" }, 0)).toEqual({ usageStatus: "inactive", note: "메모", usageStatusSource: "auto" });
    expect(resolveCollectedTableUsage({ usageStatus: "inactive", note: "메모", usageStatusSource: "auto" }, 2)).toEqual({
      usageStatus: "active",
      usageStatusSource: "auto",
    });
  });
});
