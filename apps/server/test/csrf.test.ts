import { describe, expect, it } from "vitest";
import { isSameOriginRequest } from "../src/http/csrf";

const allowed = ["https://gptdba.example.com", "http://localhost:5173"];

describe("isSameOriginRequest", () => {
  it("always allows safe methods", () => {
    expect(isSameOriginRequest("GET", {}, allowed)).toBe(true);
    expect(isSameOriginRequest("HEAD", { origin: "https://evil.example" }, allowed)).toBe(true);
    expect(isSameOriginRequest("OPTIONS", {}, allowed)).toBe(true);
  });

  it("accepts a state-changing request whose Origin is allowed", () => {
    expect(isSameOriginRequest("POST", { origin: "https://gptdba.example.com" }, allowed)).toBe(true);
    expect(isSameOriginRequest("DELETE", { origin: "http://localhost:5173", "sec-fetch-site": "same-origin" }, allowed)).toBe(true);
  });

  it("rejects other origins, 'null', cross-site and same-site fetch metadata, and missing evidence", () => {
    expect(isSameOriginRequest("POST", { origin: "https://evil.example" }, allowed)).toBe(false);
    expect(isSameOriginRequest("POST", { origin: "https://gptdba.example.com.evil.example" }, allowed)).toBe(false);
    expect(isSameOriginRequest("POST", { origin: "null" }, allowed)).toBe(false);
    expect(isSameOriginRequest("POST", { origin: "https://gptdba.example.com", "sec-fetch-site": "cross-site" }, allowed)).toBe(false);
    expect(isSameOriginRequest("PUT", { origin: "https://gptdba.example.com", "sec-fetch-site": "same-site" }, allowed)).toBe(false);
    expect(isSameOriginRequest("POST", { "sec-fetch-site": "none" }, allowed)).toBe(false);
    expect(isSameOriginRequest("POST", {}, allowed)).toBe(false);
    expect(isSameOriginRequest("PATCH", { origin: "https://gptdba.example.com" }, [])).toBe(false);
  });

  it("does not trust Sec-Fetch-Site alone (an Origin must also match)", () => {
    expect(isSameOriginRequest("POST", { "sec-fetch-site": "same-origin" }, allowed)).toBe(false);
  });
});
