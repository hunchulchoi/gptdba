import { describe, expect, it } from "vitest";
import { applyChange, applyGlossaryMutation, emptyChange, planGlossaryImport, validateGlossary } from "../src/domain/glossaryModel";
import type { GlossaryResponse } from "../src/api/contracts";

const empty = (): GlossaryResponse => ({ words: [], domains: [], terms: [], glossaryVersion: 0 });
let n = 0;
const ids = () => `id-${++n}`;

describe("planGlossaryImport", () => {
  it("keeps a deterministic id source and reports the rows of an error", () => {
    const plan = planGlossaryImport(empty(), { words: [{ row: 2, input: { name: "고객", abbreviation: "CUST" } }, { row: 3, input: { name: "", abbreviation: "X" } }] }, "merge", ids);
    expect(plan.result.errors).toEqual([expect.objectContaining({ sheet: "단어", row: 3 })]);
    expect(plan.change).toEqual(emptyChange());
    expect(plan.result.added.words).toBe(1); // the preview still counts what is valid
  });

  it("passes on errors found while reading the file and does not apply", () => {
    const plan = planGlossaryImport(empty(), { words: [{ row: 2, input: { name: "고객", abbreviation: "CUST" } }], errors: [{ sheet: "도메인", row: 5, message: "길이는 숫자여야 합니다" }] }, "merge", ids);
    expect(plan.result.errors).toEqual([{ sheet: "도메인", row: 5, message: "길이는 숫자여야 합니다" }]);
    expect(plan.change).toEqual(emptyChange());
  });

  it("a term row without words or with an unknown domain is an error on its row", () => {
    const plan = planGlossaryImport(
      empty(),
      {
        words: [{ row: 2, input: { name: "고객", abbreviation: "CUST" } }],
        terms: [
          { row: 2, input: { name: "빈용어", wordNames: [] } },
          { row: 3, input: { name: "도메인없음", wordNames: ["고객"], domainName: "없는도메인" } },
        ],
      },
      "merge",
      ids,
    );
    expect(plan.result.errors.map((e) => [e.sheet, e.row])).toEqual([["용어", 2], ["용어", 3]]);
  });

  it("stops listing errors at 200", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ row: i + 2, input: { name: "", abbreviation: "A" } }));
    expect(planGlossaryImport(empty(), { words: rows }, "merge", ids).result.errors).toHaveLength(200);
  });
});

describe("applyGlossaryMutation + applyChange", () => {
  it("builds the next state and raises the version once per change", () => {
    const state = empty();
    const created = applyGlossaryMutation(state, { kind: "word", op: "create", input: { name: "고객", abbreviation: "cust" } }, ids);
    const next = applyChange(state, created.change);
    expect(next.glossaryVersion).toBe(1);
    expect(next.words).toEqual([created.result]);
    expect(applyChange(next, emptyChange()).glossaryVersion).toBe(1);
  });
});

describe("validateGlossary", () => {
  it("accepts a consistent glossary and finds a synonym that is another word's abbreviation", () => {
    const words = [
      { id: "1", name: "고객", abbreviation: "CUST", synonyms: ["CUS"], isClassWord: false, version: 1 },
      { id: "2", name: "손님", abbreviation: "GUEST", synonyms: [], isClassWord: false, version: 1 },
    ];
    expect(validateGlossary({ words, domains: [], terms: [] })).toEqual([]);
    const clash = validateGlossary({ words: [...words.slice(0, 1), { ...words[1], synonyms: ["CUST"] }], domains: [], terms: [] });
    expect(clash).toEqual([expect.objectContaining({ id: "2", duplicate: true })]);
  });
});
