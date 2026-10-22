export interface QueryScore {
  recall5: number;
  recall10: number;
  reciprocalRank: number;
}

/** `ranked`: object ids in result order; `expected`: the objects a good answer contains. */
export function scoreQuery(ranked: string[], expected: string[]): QueryScore {
  const recallAt = (k: number): number => (expected.length === 0 ? 0 : expected.filter((id) => ranked.slice(0, k).includes(id)).length / expected.length);
  const first = ranked.findIndex((id) => expected.includes(id));
  return { recall5: recallAt(5), recall10: recallAt(10), reciprocalRank: first < 0 ? 0 : 1 / (first + 1) };
}

/** Nearest-rank percentile (0 for no values). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

export interface Summary {
  queries: number;
  recall5: number;
  recall10: number;
  mrr: number;
  p50: number;
  p95: number;
}

export function summarize(scores: (QueryScore & { ms: number })[]): Summary {
  const mean = (pick: (s: QueryScore) => number): number => (scores.length === 0 ? 0 : scores.reduce((sum, s) => sum + pick(s), 0) / scores.length);
  const times = scores.map((s) => s.ms);
  return { queries: scores.length, recall5: mean((s) => s.recall5), recall10: mean((s) => s.recall10), mrr: mean((s) => s.reciprocalRank), p50: percentile(times, 50), p95: percentile(times, 95) };
}
