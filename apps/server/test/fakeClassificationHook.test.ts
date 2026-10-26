import { describe, expect, it } from "vitest";
import { ClassificationInput, buildClassificationInput } from "@gptdba/core";
import { fakeClassificationFromEnv } from "../src/classification/fakeClassificationProvider";

const object = (name: string, extra: Partial<Parameters<typeof buildClassificationInput>[0]> = {}, stage: 1 | 2 = 1): ClassificationInput =>
  buildClassificationInput({ id: `table:public.${name}`, kind: "table", schema: "public", name, columns: [], foreignKeys: [], relations: [], ...extra }, stage);
const request = (input: ClassificationInput, stage: 1 | 2 | 3 = 1) => ({ stage, vocabulary: { business: [], tags: [] }, object: input });

describe("fakeClassificationFromEnv (test-only hook)", () => {
  it("is absent unless GPTDBA_CLASSIFICATION_PROVIDER=fake", () => {
    expect(fakeClassificationFromEnv({})).toBeUndefined();
    expect(fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "" })).toBeUndefined();
    expect(fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "fake", NODE_ENV: "development" })).toBeDefined();
  });

  it("refuses to start in production and on unknown values", () => {
    expect(() => fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "fake", NODE_ENV: "production" })).toThrow(/production/);
    expect(() => fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "openai" })).toThrow(/GPTDBA_CLASSIFICATION_PROVIDER/);
  });

  it("classifies deterministically by name and comment keywords", async () => {
    const provider = fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "fake" })!;
    expect(provider).toMatchObject({ id: "fake" });
    const orders = await provider.classify(request(object("tb_order", { comment: "주문 헤더" })));
    expect(orders.output).toMatchObject({ business: "주문", role: "transaction", needsMoreContext: false });
    expect(orders.output.confidence).toBeGreaterThanOrEqual(0.6);
    expect(orders.usage).toEqual({ inputTokens: expect.any(Number), outputTokens: expect.any(Number), cachedInputTokens: 0 });
    expect((await provider.classify(request(object("order_hist")))).output).toMatchObject({ business: "주문", role: "history" });
    expect((await provider.classify(request(object("member_cd")))).output).toMatchObject({ business: "회원", role: "code" });
    expect(await provider.classify(request(object("tb_order")))).toEqual(await provider.classify(request(object("tb_order"))));
  });

  it("is unsure at stage 1 about an object it cannot place and sure at stage 2 when its dependencies say what it is", async () => {
    const provider = fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "fake" })!;
    const stage1 = await provider.classify(request(object("zz9", { uses: ["table:public.orders"] })));
    expect(stage1.output).toMatchObject({ business: null, role: null, needsMoreContext: true });
    expect(stage1.output.confidence).toBeLessThan(0.6);
    const stage2 = await provider.classify(request(object("zz9", { uses: ["table:public.orders"] }, 2), 2));
    expect(stage2.output).toMatchObject({ business: "주문", needsMoreContext: false });
    expect(stage2.output.confidence).toBeGreaterThanOrEqual(0.6);
    expect(stage2.output.evidence).toContain("ref:table:public.orders");
  });

  it("calls beforeAttempt first and lets its refusal through", async () => {
    const provider = fakeClassificationFromEnv({ GPTDBA_CLASSIFICATION_PROVIDER: "fake" })!;
    await expect(provider.classify(request(object("a")), { beforeAttempt: async () => { throw new Error("blocked"); } })).rejects.toThrow("blocked");
  });
});
