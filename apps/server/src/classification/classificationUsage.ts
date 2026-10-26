import type { ClassificationBudgetLimits, ClassificationLimitsDto, ClassificationPricing, ClassificationUsageSummaryDto, ClassificationUsageTotalsDto } from "@gptdba/core";
import type { ClassificationUsageRow } from "./classificationStore";

/** Inclusive UTC day range of `days` days ending on the day of `now` (`YYYY-MM-DD`). */
export function rangeOfDays(now: Date, days: number): { from: string; to: string } {
  const day = (date: Date): string => date.toISOString().slice(0, 10);
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from: day(new Date(to.getTime() - (Math.max(days, 1) - 1) * 86_400_000)), to: day(to) };
}

function totalsOf(rows: readonly ClassificationUsageRow[]): ClassificationUsageTotalsDto {
  const t: ClassificationUsageTotalsDto = { requests: 0, failed: 0, cacheHits: 0, cacheHitRate: null, estimatedInputTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, avoidedEstimatedInputTokens: 0, cost: null };
  for (const r of rows) {
    if (r.outcome === "call") {
      t.requests += r.requests;
      t.estimatedInputTokens += r.estimatedInputTokens;
      t.inputTokens += r.inputTokens;
      t.outputTokens += r.outputTokens;
      t.cachedInputTokens += r.cachedInputTokens;
      if (r.cost !== null) t.cost = (t.cost ?? 0) + r.cost;
    } else if (r.outcome === "cache_hit") {
      t.cacheHits += r.requests;
      t.avoidedEstimatedInputTokens += r.estimatedInputTokens;
    } else if (r.outcome === "failed") {
      // A rejected response is billed: its tokens (and cost) are real spend even though classification failed.
      t.failed += r.requests;
      t.inputTokens += r.inputTokens;
      t.outputTokens += r.outputTokens;
      t.cachedInputTokens += r.cachedInputTokens;
      if (r.cost !== null) t.cost = (t.cost ?? 0) + r.cost;
    }
  }
  t.cacheHitRate = t.requests + t.cacheHits === 0 ? null : t.cacheHits / (t.requests + t.cacheHits);
  return t;
}

const group = <K extends string>(rows: readonly ClassificationUsageRow[], key: (row: ClassificationUsageRow) => K): Map<K, ClassificationUsageRow[]> => {
  const map = new Map<K, ClassificationUsageRow[]>();
  for (const row of rows) {
    const k = key(row);
    map.set(k, [...(map.get(k) ?? []), row]);
  }
  return map;
};

const orNull = (value: number | undefined): number | null => (value !== undefined && value > 0 ? value : null);

export function limitsDto(limits: ClassificationBudgetLimits, maxRequestsPerMinute: number): ClassificationLimitsDto {
  return {
    objectMaxInputTokens: orNull(limits.objectMaxInputTokens),
    objectMaxOutputTokens: orNull(limits.objectMaxOutputTokens),
    runMaxInputTokens: orNull(limits.runMaxInputTokens),
    runMaxOutputTokens: orNull(limits.runMaxOutputTokens),
    runMaxEnrichments: orNull(limits.runMaxEnrichments),
    dailyMaxTokens: orNull(limits.dailyMaxTokens),
    serverDailyMaxTokens: orNull(limits.serverDailyMaxTokens),
    maxRequestsPerMinute: orNull(maxRequestsPerMinute),
  };
}

/** Folds ledger rows into the usage summary: actual tokens, the estimate and the avoided estimate stay separate numbers. */
export function summarizeUsage(
  rows: readonly ClassificationUsageRow[],
  context: { connectionId: string; from: string; to: string; today: string; pricing: ClassificationPricing | undefined; limits: ClassificationBudgetLimits; maxRequestsPerMinute: number },
): ClassificationUsageSummaryDto {
  const held = [...group(rows.filter((r) => r.outcome === "held"), (r) => r.reason as string)].map(([reason, list]) => ({
    reason,
    count: list.reduce((sum, r) => sum + r.requests, 0),
    lastAt: list.map((r) => r.lastAt).sort().at(-1) as string,
  }));
  return {
    connectionId: context.connectionId,
    from: context.from,
    to: context.to,
    pricing: { configured: context.pricing !== undefined, currency: context.pricing?.currency ?? null },
    totals: totalsOf(rows),
    today: totalsOf(rows.filter((r) => r.day === context.today)),
    daily: [...group(rows, (r) => r.day)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, list]) => ({ day, ...totalsOf(list) })),
    byModel: [...group(rows, (r) => r.model)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([model, list]) => ({ model, ...totalsOf(list) })),
    held,
    limits: limitsDto(context.limits, context.maxRequestsPerMinute),
  };
}
