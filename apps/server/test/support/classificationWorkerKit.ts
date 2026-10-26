import {
  CLASSIFICATION_PROMPT_VERSION,
  ClassificationFailedError,
  ClassificationObjectData,
  ClassificationOutput,
  ClassificationProvider,
  ClassificationRequest,
  ClassificationUsage,
  EmbedContext,
} from "@gptdba/core";
import type { ClassificationCandidate, ClassificationExtras, ClassificationLoader, ClassificationSession } from "../../src/classification/classificationWorker";

export { CLASSIFICATION_PROMPT_VERSION };

export const sure = (extra: Partial<ClassificationOutput> = {}): ClassificationOutput => ({ business: "주문", role: "transaction", tags: ["매출"], summary: "주문", confidence: 0.9, needsMoreContext: false, evidence: ["name"], ...extra });
export const unsure = (extra: Partial<ClassificationOutput> = {}): ClassificationOutput => sure({ business: null, role: null, tags: [], confidence: 0.3, needsMoreContext: true, ...extra });

export type Behaviour = (request: ClassificationRequest, call: number) => ClassificationOutput | Error | Promise<ClassificationOutput | Error>;

/** A scripted provider: records every request and obeys `ctx.beforeAttempt` like the real one. */
export class ScriptedProvider implements ClassificationProvider {
  readonly id = "scripted";
  readonly destination = "classification.test";
  calls: ClassificationRequest[] = [];
  contexts: (EmbedContext | undefined)[] = [];
  behaviour: Behaviour = () => sure();
  usage: ClassificationUsage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10 };
  constructor(public model = "m1") {}

  async classify(request: ClassificationRequest, ctx?: EmbedContext): Promise<{ output: ClassificationOutput; usage: ClassificationUsage }> {
    await ctx?.beforeAttempt?.();
    this.calls.push(request);
    this.contexts.push(ctx);
    const outcome = await this.behaviour(request, this.calls.length);
    if (outcome instanceof Error) throw outcome;
    return { output: outcome, usage: this.usage };
  }
  stages(): number[] {
    return this.calls.map((call) => call.stage);
  }
  names(): string[] {
    return this.calls.map((call) => call.object.name);
  }
}

export const failure = (reason: ConstructorParameters<typeof ClassificationFailedError>[0]): ClassificationFailedError => new ClassificationFailedError(reason);

export function candidate(name: string, extra: Partial<ClassificationObjectData> = {}, canEscalate = true): ClassificationCandidate {
  const kind = extra.kind ?? "table";
  return { data: { id: `${kind}:public.${name}`, kind, schema: "public", name, columns: [{ name: "id", type: "int", pk: true }], foreignKeys: [], relations: [], uses: [], usedBy: [], ...extra }, canEscalate };
}

/** An in-memory loader over a fixed list of candidates (pages of `pageSize`). */
export class FakeLoader implements ClassificationLoader {
  candidates: ClassificationCandidate[] = [];
  extrasCalls: { objectId: string; stage: number }[] = [];
  extrasError?: Error;
  opened: string[] = [];
  openError?: Error;
  /** The collection the session opens on; tests change it to simulate a new collection. */
  collectionId = "00000000-0000-4000-8000-000000000001";
  extrasFor: (objectId: string, stage: 2 | 3) => ClassificationExtras = (objectId, stage) => ({
    evidence: { units: [{ name: objectId, startLine: 1, endLine: 2, references: [], statements: [{ kind: "select", line: 1, snippet: "select 1 from t", objectIds: [] }], comments: [], dynamicSqlLines: [], truncated: false }] },
    sourceHash: "f".repeat(64),
    ...(stage === 3 ? { source: "select * from secret_table where pw = 'hunter2'", dialect: "postgres" as const } : {}),
  });
  constructor(public pageSize = 2) {}

  async open(connectionId: string): Promise<ClassificationSession | undefined> {
    this.opened.push(connectionId);
    if (this.openError) throw this.openError;
    const loader = this;
    return {
      collectionId: loader.collectionId,
      async page(cursor, limit) {
        const start = cursor === undefined ? 0 : Number(cursor);
        const size = Math.min(limit, loader.pageSize);
        const items = loader.candidates.slice(start, start + size);
        return { items, ...(start + size < loader.candidates.length ? { nextCursor: String(start + size) } : {}) };
      },
      async extras(objectId, stage) {
        loader.extrasCalls.push({ objectId, stage });
        if (loader.extrasError) throw loader.extrasError;
        return loader.extrasFor(objectId, stage);
      },
    };
  }
}
