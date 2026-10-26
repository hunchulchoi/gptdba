import { describe, expect, it } from "vitest";
import {
  CLASSIFICATION_LIMITS,
  CLASSIFICATION_PROMPT_VERSION,
  CLASSIFICATION_ROLE_LABELS,
  ClassificationObjectData,
  ClassificationOutput,
  EVIDENCE_EXTRACTOR_VERSION,
  InvalidArgumentError,
  SourceEvidenceDto,
  buildClassificationInput,
  canonicalJson,
  classificationInputHash,
  classificationStatusOf,
  mergeClassificationTags,
  needsEscalation,
  normalizeDecisionValues,
  readAiClassificationSettings,
  validateClassificationOutput,
} from "../src";

const base = (extra: Partial<ClassificationObjectData> = {}): ClassificationObjectData => ({
  id: "table:public.orders",
  kind: "table",
  schema: "public",
  name: "orders",
  comment: "주문",
  teamDescription: "고객 주문 헤더",
  columns: [
    { name: "order_no", type: "bigint", comment: "주문번호", pk: true },
    { name: "cust_no", type: "bigint", fk: true },
    { name: "phone", type: "varchar(20)", comment: "고객 휴대폰", sensitive: true },
  ],
  foreignKeys: [{ to: "table:public.customers", columns: ["cust_no"] }],
  relations: [{ to: "table:public.items", label: "품목" }],
  uses: ["table:public.customers"],
  usedBy: ["view:public.v_orders"],
  ...extra,
});

const evidence = (): SourceEvidenceDto => ({
  objectId: "procedure:public.p",
  extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
  status: "complete",
  references: [],
  redactions: 0,
  units: [
    {
      name: "p",
      startLine: 1,
      endLine: 10,
      references: [],
      statements: Array.from({ length: 20 }, (_, i) => ({ kind: "select" as const, line: i + 1, snippet: `select ${i} from t`, objectIds: [] })),
      comments: Array.from({ length: 14 }, (_, i) => ({ line: i + 1, text: `comment ${i}` })),
      dynamicSqlLines: [],
      truncated: false,
    },
  ],
});

describe("buildClassificationInput", () => {
  it("stage 1 carries metadata only: no dependencies, evidence or source", () => {
    const input = buildClassificationInput(base({ evidence: evidence(), source: "select 1" }), 1);
    expect(input).toMatchObject({ id: "table:public.orders", kind: "table", schema: "public", name: "orders", comment: "주문", teamDescription: "고객 주문 헤더" });
    expect(input.columns.map((c) => c.name)).toEqual(["order_no", "cust_no", "phone"]);
    expect(input.columns[0]).toEqual({ name: "order_no", type: "bigint", comment: "주문번호", pk: true });
    expect(input.columns[1]).toEqual({ name: "cust_no", type: "bigint", fk: true });
    expect(input.foreignKeys).toEqual([{ to: "table:public.customers", columns: ["cust_no"] }]);
    expect(input.relations).toEqual([{ to: "table:public.items", label: "품목" }]);
    for (const key of ["uses", "usedBy", "statements", "comments", "source"]) {
      expect(input).not.toHaveProperty(key);
    }
  });

  it("strips the comment of a confirmed sensitive column and marks it", () => {
    const input = buildClassificationInput(base(), 1);
    expect(input.columns[2]).toEqual({ name: "phone", type: "varchar(20)", sensitive: true });
    expect(JSON.stringify(input)).not.toContain("휴대폰");
  });

  it("stage 2 adds dependency names and capped evidence statements and comments with stable keys", () => {
    const input = buildClassificationInput(base({ kind: "procedure", evidence: evidence() }), 2);
    expect(input.uses).toEqual(["table:public.customers"]);
    expect(input.usedBy).toEqual(["view:public.v_orders"]);
    expect(input.statements).toHaveLength(CLASSIFICATION_LIMITS.statements);
    expect(input.statements?.[0]).toEqual({ key: "stmt:p#1", kind: "select", snippet: "select 0 from t" });
    expect(input.comments).toHaveLength(CLASSIFICATION_LIMITS.comments);
    expect(input.comments?.[0]).toEqual({ key: "comment:p#1", text: "comment 0" });
    expect(input).not.toHaveProperty("source");
  });

  it("caps columns, dependencies and flags the truncation", () => {
    const columns = Array.from({ length: 100 }, (_, i) => ({ name: `c${i}`, type: "int" }));
    const names = Array.from({ length: 40 }, (_, i) => `table:public.t${i}`);
    const input = buildClassificationInput(base({ columns, uses: names, usedBy: names }), 2);
    expect(input.columns).toHaveLength(CLASSIFICATION_LIMITS.columns);
    expect(input.columnsTruncated).toBe(true);
    expect(input.uses).toHaveLength(CLASSIFICATION_LIMITS.uses);
    expect(input.usesTruncated).toBe(true);
    expect(input.usedBy).toHaveLength(CLASSIFICATION_LIMITS.usedBy);
    expect(input.usedByTruncated).toBe(true);
    const small = buildClassificationInput(base(), 2);
    expect(small).not.toHaveProperty("columnsTruncated");
    expect(small).not.toHaveProperty("usesTruncated");
  });

  it("cuts long comments", () => {
    const input = buildClassificationInput(base({ comment: "가".repeat(5000), columns: [{ name: "a", type: "int", comment: "x".repeat(1000) }] }), 1);
    expect(input.comment).toHaveLength(CLASSIFICATION_LIMITS.objectCommentChars);
    expect(input.columns[0]?.comment).toHaveLength(CLASSIFICATION_LIMITS.columnCommentChars);
  });

  it("stage 3 adds the redacted source, cut to the byte cap", () => {
    const secret = "begin insert into t values ('top-secret-value', 'a@b.com'); end;";
    const input = buildClassificationInput(base({ kind: "procedure", source: secret, dialect: "postgres" }), 3);
    expect(input.source).toContain("insert into t");
    expect(input.source).not.toContain("top-secret-value");
    expect(input.source).not.toContain("a@b.com");
    expect(input).not.toHaveProperty("sourceTruncated");

    const long = buildClassificationInput(base({ source: "select 1;\n".repeat(10_000), dialect: "oracle" }), 3);
    expect(Buffer.byteLength(long.source as string, "utf8")).toBeLessThanOrEqual(CLASSIFICATION_LIMITS.sourceBytes);
    expect(long.sourceTruncated).toBe(true);
  });

  it("stage 3 without a source sends no source key", () => {
    expect(buildClassificationInput(base(), 3)).not.toHaveProperty("source");
  });
});

describe("canonicalJson and the input hash", () => {
  it("sorts keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("is the same for key orders but changes with every hash input", () => {
    const input = buildClassificationInput(base(), 1);
    const reverse = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reverse) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)])) : value;
    const reordered = reverse(input) as typeof input;
    expect(Object.keys(reordered)).not.toEqual(Object.keys(input));
    const args = { promptVersion: CLASSIFICATION_PROMPT_VERSION, model: "m", stage: 1 as const, extractorVersion: 1, input };
    const hash = classificationInputHash(args);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(classificationInputHash({ ...args, input: reordered })).toBe(hash);
    expect(classificationInputHash({ ...args, promptVersion: "other" })).not.toBe(hash);
    expect(classificationInputHash({ ...args, model: "m2" })).not.toBe(hash);
    expect(classificationInputHash({ ...args, stage: 2 })).not.toBe(hash);
    expect(classificationInputHash({ ...args, extractorVersion: 2 })).not.toBe(hash);
    expect(classificationInputHash({ ...args, input: buildClassificationInput(base({ name: "orders2" }), 1) })).not.toBe(hash);
  });
});

const goodOutput = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  business: "주문",
  role: "transaction",
  tags: ["주문", "매출"],
  summary: "고객 주문 헤더를 저장한다.",
  confidence: 0.8,
  needsMoreContext: false,
  evidence: ["column:order_no", "comment"],
  ...extra,
});

describe("validateClassificationOutput", () => {
  it("accepts a good output", () => {
    const result = validateClassificationOutput(goodOutput());
    expect(result).toEqual({
      ok: true,
      output: { business: "주문", role: "transaction", tags: ["주문", "매출"], summary: "고객 주문 헤더를 저장한다.", confidence: 0.8, needsMoreContext: false, evidence: ["column:order_no", "comment"] },
    });
  });

  it("accepts null business and role", () => {
    const result = validateClassificationOutput(goodOutput({ business: null, role: null }));
    expect(result.ok && result.output).toMatchObject({ business: null, role: null });
  });

  it.each([
    ["a role outside the set", { role: "boss" }],
    ["more than 5 tags", { tags: ["a", "b", "c", "d", "e", "f"] }],
    ["a summary over 200 characters", { summary: "가".repeat(201) }],
    ["a confidence below 0", { confidence: -0.1 }],
    ["a confidence above 1", { confidence: 1.1 }],
    ["a non-numeric confidence", { confidence: "high" }],
    ["a NaN confidence", { confidence: Number.NaN }],
    ["a missing needsMoreContext", { needsMoreContext: undefined }],
    ["tags that are not strings", { tags: [1] }],
    ["a missing summary", { summary: undefined }],
    ["evidence that is not an array", { evidence: "x" }],
  ])("rejects %s", (_name, extra) => {
    const result = validateClassificationOutput(goodOutput(extra));
    expect(result.ok).toBe(false);
  });

  it("rejects non-objects", () => {
    for (const value of [null, undefined, "x", 3, []]) {
      expect(validateClassificationOutput(value).ok).toBe(false);
    }
  });

  it("strips control characters, folds whitespace, cuts tags and business to 30 characters, drops empty and duplicate tags", () => {
    const result = validateClassificationOutput(
      goodOutput({
        business: "  회\u0000원\n정보  ",
        tags: ["a\u0007b", "  x   y ", "x y", "", "   ", "가".repeat(40), "a,b"],
        summary: "두\u0000줄\n요약\t끝",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.business).toBe("회원 정보");
    expect(result.output.tags).toEqual(["ab", "x y", "가".repeat(30), "a b"]);
    expect(result.output.summary).toBe("두줄 요약 끝");
  });

  it("treats a blank business as null and limits evidence to 8 keys", () => {
    const result = validateClassificationOutput(goodOutput({ business: "   ", evidence: Array.from({ length: 12 }, (_, i) => `column:c${i}`) }));
    expect(result.ok && result.output.business).toBeNull();
    expect(result.ok && result.output.evidence).toHaveLength(8);
  });
});

describe("status decision", () => {
  const out = (extra: Partial<ClassificationOutput> = {}): ClassificationOutput => ({ business: "주문", role: "transaction", tags: [], summary: "s", confidence: 0.9, needsMoreContext: false, evidence: [], ...extra });

  it("is recommended at confidence 0.6 and above with a business or a role", () => {
    expect(classificationStatusOf(out())).toBe("recommended");
    expect(classificationStatusOf(out({ confidence: 0.6 }))).toBe("recommended");
    expect(classificationStatusOf(out({ business: null }))).toBe("recommended");
    expect(classificationStatusOf(out({ role: null }))).toBe("recommended");
  });

  it("is needs_review below 0.6 or when more context is wanted", () => {
    expect(classificationStatusOf(out({ confidence: 0.59 }))).toBe("needs_review");
    expect(classificationStatusOf(out({ needsMoreContext: true }))).toBe("needs_review");
  });

  it("is unclassified when business and role are both null, whatever the confidence", () => {
    expect(classificationStatusOf(out({ business: null, role: null }))).toBe("unclassified");
    expect(classificationStatusOf(out({ business: null, role: null, confidence: 0.99 }))).toBe("unclassified");
  });

  it("asks for more context below 0.6 or on request", () => {
    expect(needsEscalation(out())).toBe(false);
    expect(needsEscalation(out({ confidence: 0.59 }))).toBe(true);
    expect(needsEscalation(out({ needsMoreContext: true }))).toBe(true);
    expect(needsEscalation(out({ business: null, role: null, confidence: 0.2 }))).toBe(true);
  });
});

describe("normalizeDecisionValues", () => {
  it("normalizes like the model output and rejects bad values", () => {
    expect(normalizeDecisionValues({ business: " 정산 ", role: "master", tags: ["a", "a"], summary: " 요약 " })).toEqual({ business: "정산", role: "master", tags: ["a"], summary: "요약" });
    expect(normalizeDecisionValues({ business: null, role: null, tags: [], summary: "" })).toEqual({ business: null, role: null, tags: [], summary: "" });
    expect(() => normalizeDecisionValues({ business: "x", role: "boss", tags: [], summary: "" })).toThrow(InvalidArgumentError);
    expect(() => normalizeDecisionValues({ business: "x", role: null, tags: ["1", "2", "3", "4", "5", "6"], summary: "" })).toThrow(InvalidArgumentError);
    expect(() => normalizeDecisionValues({ business: "x", role: null, tags: [], summary: "가".repeat(201) })).toThrow(InvalidArgumentError);
    expect(() => normalizeDecisionValues("x")).toThrow(InvalidArgumentError);
  });
});

describe("mergeClassificationTags", () => {
  const values = { business: "주문", role: "transaction" as const, tags: ["매출", "고객"], summary: "" };

  it("keeps every existing tag first and adds prefixed business and role labels and the recommended tags", () => {
    expect(mergeClassificationTags(["수동", "팀A"], values)).toEqual(["수동", "팀A", "업무:주문", `역할:${CLASSIFICATION_ROLE_LABELS.transaction}`, "매출", "고객"]);
    expect(mergeClassificationTags([], values)[1]).toBe("역할:거래");
  });

  it("de-duplicates case-insensitively and never drops or reorders an existing tag", () => {
    expect(mergeClassificationTags(["업무:주문", "Sales"], { ...values, tags: ["sales", "신규"] })).toEqual(["업무:주문", "Sales", "역할:거래", "신규"]);
  });

  it("skips a null business or role", () => {
    expect(mergeClassificationTags(["a"], { business: null, role: null, tags: [], summary: "" })).toEqual(["a"]);
  });

  it("stays within 30 tags by dropping new ones, never existing ones", () => {
    const existing = Array.from({ length: 29 }, (_, i) => `t${i}`);
    const merged = mergeClassificationTags(existing, values);
    expect(merged).toHaveLength(30);
    expect(merged.slice(0, 29)).toEqual(existing);
    expect(merged[29]).toBe("업무:주문");
  });
});

describe("readAiClassificationSettings", () => {
  it("reads off for missing or malformed options", () => {
    const off = { enabled: false, maxStage: 1, approvedBy: null, approvedAt: null };
    expect(readAiClassificationSettings(undefined)).toEqual(off);
    expect(readAiClassificationSettings({})).toEqual(off);
    expect(readAiClassificationSettings({ aiClassification: "yes" })).toEqual(off);
    expect(readAiClassificationSettings({ aiClassification: { enabled: "true" } })).toEqual(off);
  });

  it("reads enabled settings and clamps an invalid maxStage to 1", () => {
    expect(readAiClassificationSettings({ aiClassification: { enabled: true, maxStage: 2, approvedBy: "u", approvedAt: "t" } })).toEqual({ enabled: true, maxStage: 2, approvedBy: "u", approvedAt: "t" });
    expect(readAiClassificationSettings({ aiClassification: { enabled: true, maxStage: 9 } }).maxStage).toBe(1);
    expect(readAiClassificationSettings({ aiClassification: { enabled: false, maxStage: 3, approvedBy: "u", approvedAt: "t" } })).toEqual({ enabled: false, maxStage: 3, approvedBy: null, approvedAt: null });
  });
});
