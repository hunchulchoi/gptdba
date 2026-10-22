import { describe, expect, it } from "vitest";
import { percentile, scoreQuery, summarize } from "../scripts/semanticEvalMetrics";

describe("semantic eval metrics", () => {
  it("scores recall@k as the share of expected objects in the top k and the reciprocal rank of the first one", () => {
    const score = scoreQuery(["a", "x", "b", "y", "z", "c"], ["b", "c", "q"]);

    expect(score.recall5).toBeCloseTo(1 / 3);
    expect(score.recall10).toBeCloseTo(2 / 3);
    expect(score.reciprocalRank).toBeCloseTo(1 / 3);
  });

  it("scores zero for a miss", () => {
    expect(scoreQuery(["x"], ["a"])).toEqual({ recall5: 0, recall10: 0, reciprocalRank: 0 });
  });

  it("computes nearest-rank percentiles", () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(100);
    expect(percentile([], 50)).toBe(0);
  });

  it("summarizes means and latency", () => {
    const summary = summarize([
      { recall5: 1, recall10: 1, reciprocalRank: 1, ms: 10 },
      { recall5: 0, recall10: 0.5, reciprocalRank: 0.5, ms: 30 },
    ]);

    expect(summary).toEqual({ queries: 2, recall5: 0.5, recall10: 0.75, mrr: 0.75, p50: 10, p95: 30 });
  });
});
