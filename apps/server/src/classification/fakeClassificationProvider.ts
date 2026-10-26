import { ClassificationOutput, ClassificationProvider, ClassificationRequest, ClassificationRole, EmbedContext } from "@gptdba/core";

const BUSINESS: [RegExp, string][] = [
  [/order|주문/i, "주문"],
  [/member|user|customer|회원|고객/i, "회원"],
  [/pay|settle|sales|정산|매출/i, "정산"],
];
const ROLE: [RegExp, ClassificationRole][] = [
  [/hist|이력/i, "history"],
  [/(^|[^a-z])(log)|로그/i, "log"],
  [/(^|[^a-z])(cd|code)([^a-z]|$)|코드/i, "code"],
  [/map|매핑/i, "mapping"],
  [/tmp|temp|stg|staging/i, "staging"],
];

const first = <T>(table: [RegExp, T][], text: string): T | undefined => table.find(([pattern]) => pattern.test(text))?.[1];

/**
 * Deterministic, network-free classifier for the browser E2E suite and tests. Test-only: selected with
 * `GPTDBA_CLASSIFICATION_PROVIDER=fake` and refused when NODE_ENV=production. It decides from keywords in the object's
 * name and comments (stage 1) and, when that finds nothing, from the names of the objects it uses / is used by (stage 2).
 */
class FakeServerClassificationProvider implements ClassificationProvider {
  readonly id = "fake";
  readonly model = "fake-classifier";
  readonly destination = "classification.fake";

  async classify(request: ClassificationRequest, ctx?: EmbedContext): Promise<{ output: ClassificationOutput; usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } }> {
    await ctx?.beforeAttempt?.();
    const object = request.object;
    const own = [object.name, object.comment ?? "", object.teamDescription ?? ""].join(" ");
    let business = first(BUSINESS, own);
    let evidence = business === undefined ? [] : ["name"];
    if (business === undefined && request.stage >= 2) {
      const refs = [...(object.uses ?? []), ...(object.usedBy ?? [])];
      const ref = refs.find((id) => first(BUSINESS, id) !== undefined);
      if (ref !== undefined) {
        business = first(BUSINESS, ref);
        evidence = [`ref:${ref}`];
      }
    }
    const found = business !== undefined;
    let role: ClassificationRole | undefined = found ? first(ROLE, own) : undefined;
    if (found && role === undefined) role = object.kind === "view" ? "report" : "transaction";
    const output: ClassificationOutput = {
      business: business ?? null,
      role: role ?? null,
      tags: business === undefined ? [] : [business],
      summary: found ? `${business} 업무의 ${object.name}` : "",
      confidence: found ? 0.9 : 0.3,
      needsMoreContext: !found && request.stage < 3,
      evidence,
    };
    return { output, usage: { inputTokens: 100 + own.length, outputTokens: 20, cachedInputTokens: 0 } };
  }
}

/** The fake provider when `GPTDBA_CLASSIFICATION_PROVIDER=fake`; undefined when unset. Never allowed in production. */
export function fakeClassificationFromEnv(env: NodeJS.ProcessEnv): ClassificationProvider | undefined {
  const choice = (env.GPTDBA_CLASSIFICATION_PROVIDER ?? "").trim().toLowerCase();
  if (choice === "") {
    return undefined;
  }
  if (choice !== "fake") {
    throw new Error("GPTDBA_CLASSIFICATION_PROVIDER must be fake (test-only) or unset");
  }
  if (env.NODE_ENV === "production") {
    throw new Error("GPTDBA_CLASSIFICATION_PROVIDER=fake is not allowed in production");
  }
  return new FakeServerClassificationProvider();
}
