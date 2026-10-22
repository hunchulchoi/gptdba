import { describe, expect, it } from "vitest";
import { resolveCommandProfileId } from "../src/core/profileScope";

describe("resolveCommandProfileId", () => {
  it("prefers the tree node's profile over the active profile", () => {
    expect(resolveCommandProfileId({ profileId: "A" }, "B")).toBe("A");
  });

  it("falls back to the active profile when invoked without a node", () => {
    expect(resolveCommandProfileId(undefined, "B")).toBe("B");
    expect(resolveCommandProfileId({}, "B")).toBe("B");
  });

  it("returns undefined when neither exists", () => {
    expect(resolveCommandProfileId(undefined, undefined)).toBeUndefined();
  });
});
