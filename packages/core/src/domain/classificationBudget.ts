import type { ClassificationStage } from "../api/contracts";
import type { ClassificationRequest, ClassificationUsage } from "../ports/classificationProvider";
import { CLASSIFICATION_SYSTEM_PROMPT, canonicalJson } from "./classification";

/**
 * Token budgets, estimates and cost of AI classification (GPTWEB-34). Pure functions only. An estimate is made BEFORE a
 * request, from the text that would be sent; the actual tokens come from the provider's `usage` afterwards. The two are
 * never mixed: budgets are checked against the estimate (and the actual tokens already used), the usage summary reports
 * both side by side.
 */

/** Bytes of UTF-8 text per token the estimate assumes. Conservative for English, close for Korean and code. */
export const ESTIMATED_BYTES_PER_TOKEN = 3;

export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / ESTIMATED_BYTES_PER_TOKEN);
}

/** Estimated input tokens of one request: the fixed system prompt plus the canonical user message. */
export function estimateClassificationTokens(request: ClassificationRequest): number {
  return estimateTokens(CLASSIFICATION_SYSTEM_PROMPT) + estimateTokens(canonicalJson({ stage: request.stage, vocabulary: request.vocabulary, object: request.object }));
}

/** Unit prices per one million tokens, in `currency`. Absent when the operator configured none. */
export interface ClassificationPricing {
  currency: string;
  inputPer1M: number;
  /** Price of cached input; the input price when absent. */
  cachedInputPer1M?: number;
  outputPer1M: number;
}

/** Cost of one call's actual usage; null without prices. `inputTokens` includes the cached part, as providers report it. */
export function classificationCost(usage: ClassificationUsage, pricing: ClassificationPricing | undefined): number | null {
  if (pricing === undefined) {
    return null;
  }
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const uncached = usage.inputTokens - cached;
  return (uncached * pricing.inputPer1M + cached * (pricing.cachedInputPer1M ?? pricing.inputPer1M) + usage.outputTokens * pricing.outputPer1M) / 1_000_000;
}

/** Budget limits; an absent or 0 value means "no limit". */
export interface ClassificationBudgetLimits {
  /** Estimated input tokens one request may have; larger objects are held, not sent. */
  objectMaxInputTokens?: number;
  /** Output tokens one request may produce (sent to the provider as its completion cap). */
  objectMaxOutputTokens?: number;
  /** One run of one connection (the "job"): actual input / output tokens it may spend. */
  runMaxInputTokens?: number;
  runMaxOutputTokens?: number;
  /** Stage 2 and 3 requests one run may make. */
  runMaxEnrichments?: number;
  /** Actual input + output tokens per UTC day, per connection and for the whole server. */
  dailyMaxTokens?: number;
  serverDailyMaxTokens?: number;
}

export type ClassificationHoldReason = "OBJECT_TOO_LARGE" | "RUN_INPUT_BUDGET" | "RUN_OUTPUT_BUDGET" | "RUN_ENRICHMENT_LIMIT" | "DAILY_BUDGET" | "SERVER_DAILY_BUDGET";

export const CLASSIFICATION_HOLD_REASONS: readonly ClassificationHoldReason[] = ["OBJECT_TOO_LARGE", "RUN_INPUT_BUDGET", "RUN_OUTPUT_BUDGET", "RUN_ENRICHMENT_LIMIT", "DAILY_BUDGET", "SERVER_DAILY_BUDGET"];

/**
 * - `object`: only this object is held; the run goes on.
 * - `enrichment`: no more stage 2/3 requests in this run; stage 1 goes on.
 * - `run`: the run stops; what is left waits for the next run (next sweep or collection), never retried in a loop.
 */
export type ClassificationBudgetScope = "object" | "enrichment" | "run";

export type BudgetVerdict = { ok: true } | { ok: false; reason: ClassificationHoldReason; scope: ClassificationBudgetScope };

const limited = (limit: number | undefined): limit is number => limit !== undefined && limit > 0;

export function budgetVerdict(input: {
  limits: ClassificationBudgetLimits;
  stage: ClassificationStage;
  estimatedInput: number;
  run: { inputTokens: number; outputTokens: number; enrichments: number };
  today: { connection: number; server: number };
}): BudgetVerdict {
  const { limits, stage, estimatedInput, run, today } = input;
  if (limited(limits.objectMaxInputTokens) && estimatedInput > limits.objectMaxInputTokens) {
    return { ok: false, reason: "OBJECT_TOO_LARGE", scope: "object" };
  }
  if (limited(limits.runMaxInputTokens) && run.inputTokens + estimatedInput > limits.runMaxInputTokens) {
    return { ok: false, reason: "RUN_INPUT_BUDGET", scope: "run" };
  }
  if (limited(limits.runMaxOutputTokens) && run.outputTokens >= limits.runMaxOutputTokens) {
    return { ok: false, reason: "RUN_OUTPUT_BUDGET", scope: "run" };
  }
  if (limited(limits.dailyMaxTokens) && today.connection + estimatedInput > limits.dailyMaxTokens) {
    return { ok: false, reason: "DAILY_BUDGET", scope: "run" };
  }
  if (limited(limits.serverDailyMaxTokens) && today.server + estimatedInput > limits.serverDailyMaxTokens) {
    return { ok: false, reason: "SERVER_DAILY_BUDGET", scope: "run" };
  }
  if (stage >= 2 && limited(limits.runMaxEnrichments) && run.enrichments >= limits.runMaxEnrichments) {
    return { ok: false, reason: "RUN_ENRICHMENT_LIMIT", scope: "enrichment" };
  }
  return { ok: true };
}

/**
 * The completion cap to send: the smallest of the per-object cap and what the run's output budget and the daily budgets
 * (input + output, after the estimated input of this request) have left. Nothing left means the object is held, not sent.
 */
export function effectiveOutputCap(input: {
  limits: ClassificationBudgetLimits;
  estimatedInput: number;
  run: { inputTokens: number; outputTokens: number; enrichments: number };
  today: { connection: number; server: number };
}): { ok: true; cap?: number } | { ok: false; reason: ClassificationHoldReason; scope: ClassificationBudgetScope } {
  const { limits, estimatedInput, run, today } = input;
  let cap: number | undefined = limited(limits.objectMaxOutputTokens) ? limits.objectMaxOutputTokens : undefined;
  const bounds: [number | undefined, ClassificationHoldReason][] = [
    [limited(limits.runMaxOutputTokens) ? limits.runMaxOutputTokens - run.outputTokens : undefined, "RUN_OUTPUT_BUDGET"],
    [limited(limits.dailyMaxTokens) ? limits.dailyMaxTokens - today.connection - estimatedInput : undefined, "DAILY_BUDGET"],
    [limited(limits.serverDailyMaxTokens) ? limits.serverDailyMaxTokens - today.server - estimatedInput : undefined, "SERVER_DAILY_BUDGET"],
  ];
  for (const [left, reason] of bounds) {
    if (left === undefined) continue;
    if (left <= 0) return { ok: false, reason, scope: "run" };
    cap = cap === undefined ? left : Math.min(cap, left);
  }
  return cap === undefined ? { ok: true } : { ok: true, cap };
}
