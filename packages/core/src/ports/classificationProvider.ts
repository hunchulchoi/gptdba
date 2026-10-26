import type { ClassificationStage } from "../api/contracts";
import type { ClassificationInput, ClassificationOutput } from "../domain/classification";
import type { EmbedContext } from "./embeddingProvider";

/** What is sent for one object (GPTWEB-33 §2). */
export interface ClassificationRequest {
  stage: ClassificationStage;
  /** Business names and tags the team already confirmed on this connection, for consistent naming (each list at most 50). */
  vocabulary: { business: string[]; tags: string[] };
  object: ClassificationInput;
  /** Cap on the tokens the answer may use (GPTWEB-34 `GPTDBA_AI_OBJECT_MAX_OUTPUT_TOKENS`); the provider default when absent. */
  maxOutputTokens?: number;
}

/** Tokens one call used, as the provider reports them. */
export interface ClassificationUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/**
 * Classifies an object by business meaning. Separate from `EmbeddingProvider` and IDE neutral. A provider has one
 * model. `ctx.beforeAttempt` runs immediately before EVERY request (retries included); whatever it throws propagates.
 * Failures are `ClassificationFailedError`s with fixed text; the output has already passed `validateClassificationOutput`.
 */
export interface ClassificationProvider {
  /** Provider family, e.g. "openai". */
  readonly id: string;
  readonly model: string;
  /** Host the requests go to, for the opt-in notice; absent for local models. */
  readonly destination?: string;
  classify(request: ClassificationRequest, ctx?: EmbedContext): Promise<{ output: ClassificationOutput; usage: ClassificationUsage }>;
}
