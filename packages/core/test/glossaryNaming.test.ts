import { describe, expect, it } from "vitest";
import type { GlossaryDomainDto, GlossaryTermDto, GlossaryWordDto } from "../src/api/contracts";
import { buildGlossaryIndex, checkColumnNaming, resolveTermQuery, tokenizeForNaming } from "../src/domain/glossaryNaming";

let n = 0;
const word = (name: string, abbreviation: string, extra: Partial<GlossaryWordDto> = {}): GlossaryWordDto => ({ id: `w${++n}`, name, abbreviation, synonyms: [], isClassWord: false, version: 1, ...extra });
const domain = (name: string, group: string, dataType: string, length?: number, scale?: number): GlossaryDomainDto => ({ id: `d${++n}`, name, group, dataType, ...(length === undefined ? {} : { length }), ...(scale === undefined ? {} : { scale }), version: 1 });

const words = [
  word("고객", "CUST", { synonyms: ["CUS", "CSTMR"] }),
  word("번호", "NO", { synonyms: ["NUM", "NBR"], isClassWord: true }),
  word("명", "NM", { synonyms: ["NAME"], isClassWord: true }),
  word("주문", "ORD"),
  word("일자", "DT", { synonyms: ["DATE"], isClassWord: true }),
  word("판매", "SALE"),
  word("금액", "AMT", { synonyms: ["AMOUNT"], isClassWord: true }),
  word("주소", "ADDR"),
  word("코드", "CD", { isClassWord: true }),
  word("메모", "MEMO"),
  word("월", "MM2"), // an abbreviation that itself ends in a digit
];
const byName = (name: string) => words.find((w) => w.name === name) as GlossaryWordDto;
const domains = [domain("번호V20", "번호", "varchar", 20), domain("명V100", "명", "varchar", 100), domain("일자D", "일자", "date"), domain("금액N15", "금액", "numeric", 15, 0), domain("주소V200", "주소", "varchar", 200)];
const byDomain = (name: string) => domains.find((d) => d.name === name) as GlossaryDomainDto;
const term = (name: string, columnName: string, wordNames: string[], domainName?: string): GlossaryTermDto => ({
  id: `t${++n}`,
  name,
  columnName,
  wordIds: wordNames.map((w) => byName(w).id),
  ...(domainName === undefined ? {} : { domainId: byDomain(domainName).id }),
  version: 1,
});
const terms = [
  term("고객번호", "CUST_NO", ["고객", "번호"], "번호V20"),
  term("고객명", "CUST_NM", ["고객", "명"], "명V100"),
  term("주문일자", "ORD_DT", ["주문", "일자"], "일자D"),
  term("판매금액", "SALE_AMT", ["판매", "금액"], "금액N15"),
  term("주소", "ADDR", ["주소"], "주소V200"),
  term("메모", "MEMO", ["메모"]), // a term without a domain
];
const index = buildGlossaryIndex({ words, domains, terms });
const check = (name: string, dataType: string) => checkColumnNaming({ name, dataType }, index);

describe("tokenizeForNaming", () => {
  it("splits on _ - space and camelCase and upper-cases", () => {
    expect(tokenizeForNaming("cust_no")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("custNo")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("CustNo")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("CUST-NO")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("cust no")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("userIPAddress")).toEqual(["USER", "IP", "ADDRESS"]);
    expect(tokenizeForNaming("CUST_NO")).toEqual(["CUST", "NO"]);
  });
  it("joins a numeric-only token to the one before it and keeps trailing digits", () => {
    expect(tokenizeForNaming("ADDR_1")).toEqual(["ADDR1"]);
    expect(tokenizeForNaming("ADDR1")).toEqual(["ADDR1"]);
    expect(tokenizeForNaming("CUST_ADDR_2_NM")).toEqual(["CUST", "ADDR2", "NM"]);
    expect(tokenizeForNaming("1_ADDR")).toEqual(["1", "ADDR"]);
  });
  it("drops empty tokens", () => {
    expect(tokenizeForNaming("__CUST__NO_")).toEqual(["CUST", "NO"]);
    expect(tokenizeForNaming("")).toEqual([]);
  });
});

describe("checkColumnNaming: compliant names", () => {
  it.each([
    ["CUST_NO", "VARCHAR2(20)"],
    ["CUST_NO", "varchar(20)"],
    ["cust_no", "varchar(20)"],
    ["custNo", "varchar(20)"],
    ["CUST_NM", "VARCHAR2(100 BYTE)"],
    ["ORD_DT", "DATE"],
    ["ORD_DT", "date"],
    ["SALE_AMT", "NUMBER(15,0)"],
    ["SALE_AMT", "bigint"],
    ["SALE_AMT", "decimal(15,0)"],
    ["ADDR", "varchar(200)"],
    ["MEMO", "text"], // term without a domain: nothing to compare
    ["MEMO", "integer"],
  ])("%s %s", (name, type) => {
    expect(check(name, type)).toEqual([]);
  });

  it("accepts a numeric serial after a standard word and checks the term without the serial", () => {
    expect(check("ADDR1", "varchar(200)")).toEqual([]);
    expect(check("ADDR_1", "varchar(200)")).toEqual([]);
    expect(check("ADDR_2", "VARCHAR2(200)")).toEqual([]);
    const mismatch = check("ADDR1", "varchar(100)");
    expect(mismatch.map((f) => f.rule)).toEqual(["DOMAIN_MISMATCH"]);
  });

  it("prefers an abbreviation that carries digits", () => {
    expect(check("MM2", "int").map((f) => f.rule)).toEqual(["UNREGISTERED_TERM"]);
    expect(check("MM2", "int")[0].message).toContain("MM2");
  });
});

describe("checkColumnNaming: NON_STANDARD_WORD", () => {
  it("flags a registered synonym and suggests the standard abbreviation", () => {
    const [finding, ...rest] = check("CUS_NO", "varchar(20)");
    expect(rest).toEqual([]);
    expect(finding.rule).toBe("NON_STANDARD_WORD");
    expect(finding.severity).toBe("error");
    expect(finding.suggestion).toBe("CUST");
    expect(finding.message).toBe('"CUS"는 비표준 단어입니다 → "CUST"(고객)');
  });
  it("covers every synonym of the word and reports several tokens in one finding", () => {
    expect(check("CSTMR_NO", "varchar(20)")[0].suggestion).toBe("CUST");
    const both = check("CUS_NAME", "varchar(100)");
    expect(both).toHaveLength(1);
    expect(both[0].suggestion).toBe("CUST, NM");
    expect(both[0].message).toBe('"CUS"는 비표준 단어입니다 → "CUST"(고객); "NAME"는 비표준 단어입니다 → "NM"(명)');
  });
  it("sees a synonym with a serial", () => {
    expect(check("CUS1", "varchar(20)")[0]).toMatchObject({ rule: "NON_STANDARD_WORD", suggestion: "CUST1" });
  });
  it("works for camelCase and lower case names", () => {
    expect(check("custName", "varchar(100)")[0]).toMatchObject({ rule: "NON_STANDARD_WORD", suggestion: "NM" });
  });
});

describe("checkColumnNaming: UNKNOWN_WORD", () => {
  it("flags a token that is neither abbreviation nor synonym", () => {
    const [finding] = check("CUST_XYZ", "varchar(20)");
    expect(finding).toMatchObject({ rule: "UNKNOWN_WORD", severity: "error" });
    expect(finding.suggestion).toBeUndefined();
    expect(finding.message).toContain('"XYZ"');
  });
  it("suggests up to three abbreviations within edit distance 2, closest first", () => {
    const close = check("CUSTT_NO", "varchar(20)")[0];
    expect(close).toMatchObject({ rule: "UNKNOWN_WORD", suggestion: "CUST" });
    const swapped = check("CSUT_NO", "varchar(20)")[0];
    expect(swapped.suggestion).toBe("CUST");
    const many = checkColumnNaming(
      { name: "AB", dataType: "x" },
      buildGlossaryIndex({ words: ["AA", "AC", "AD", "AE", "ABCD"].map((a, i) => word(`w${i}`, a)), domains: [], terms: [] }),
    );
    expect(many[0].suggestion?.split(", ")).toEqual(["AA", "AC", "AD"]);
  });
  it("allows only one edit for very short tokens", () => {
    const f = check("N_CUST", "varchar(20)")[0];
    expect(f.rule).toBe("UNKNOWN_WORD");
    expect(f.suggestion).toBe("NM, NO");
    expect(check("QQQ_NO", "varchar(20)")[0].suggestion).toBeUndefined();
  });
  it("reports synonyms and unknown words of one name as two findings in rule order", () => {
    expect(check("CUS_XYZ", "varchar(20)").map((f) => f.rule)).toEqual(["NON_STANDARD_WORD", "UNKNOWN_WORD"]);
  });
  it("treats a leading number as an unknown word", () => {
    expect(check("1_ADDR", "varchar(20)")[0].rule).toBe("UNKNOWN_WORD");
  });
});

describe("checkColumnNaming: terms and domains", () => {
  it("DOMAIN_MISMATCH when the length differs, with the expected domain as suggestion", () => {
    const [finding, ...rest] = check("CUST_NO", "varchar(10)");
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ rule: "DOMAIN_MISMATCH", severity: "error", suggestion: "번호V20 = varchar(20)" });
    expect(finding.message).toContain("CUST_NO");
    expect(finding.message).toContain("varchar(10)");
    expect(finding.message).toContain("번호V20");
  });
  it("DOMAIN_MISMATCH for a different family or number scale", () => {
    expect(check("ORD_DT", "varchar(8)")[0].rule).toBe("DOMAIN_MISMATCH");
    expect(check("ORD_DT", "timestamp(6)")[0].rule).toBe("DOMAIN_MISMATCH");
    expect(check("SALE_AMT", "NUMBER(15,2)")[0]).toMatchObject({ rule: "DOMAIN_MISMATCH", suggestion: "금액N15 = numeric(15,0)" });
    expect(check("CUST_NM", "char(100)")[0].rule).toBe("DOMAIN_MISMATCH");
  });
  it("says that the length could not be compared when the collected type has none", () => {
    const f = check("CUST_NO", "integer")[0];
    expect(f.rule).toBe("DOMAIN_MISMATCH");
    expect(f.message).toContain("길이");
    expect(f.message).toContain("비교하지 못");
    // The same column with a length does not carry the note.
    expect(check("CUST_NO", "integer(5)")[0].message).not.toContain("비교하지 못");
    // And a matching family without a length is compliant.
    expect(check("CUST_NO", "character varying")).toEqual([]);
  });
  it("UNREGISTERED_TERM (warning) when every word is standard but the combination is not a term", () => {
    const [finding, ...rest] = check("SALE_CD", "varchar(10)");
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ rule: "UNREGISTERED_TERM", severity: "warning" });
    expect(finding.message).toContain("SALE_CD");
    expect(check("ORD_CUST_NO", "varchar(20)")[0].rule).toBe("UNREGISTERED_TERM");
  });
  it("does not report UNREGISTERED_TERM or DOMAIN_MISMATCH while a name has non-standard words", () => {
    expect(check("CUS_NO", "integer").map((f) => f.rule)).toEqual(["NON_STANDARD_WORD"]);
  });
});

describe("checkColumnNaming: edge cases", () => {
  it("returns nothing for an empty glossary index", () => {
    expect(checkColumnNaming({ name: "ANYTHING", dataType: "int" }, buildGlossaryIndex({ words: [], domains: [], terms: [] }))).toEqual([]);
  });
  it("returns nothing for a name without tokens", () => {
    expect(check("___", "int")).toEqual([]);
  });
});

describe("resolveTermQuery", () => {
  it("resolves a term name to its column name and a word name to its abbreviation", () => {
    expect(resolveTermQuery(index, "고객번호")).toEqual([{ kind: "term", name: "고객번호", physical: "CUST_NO" }]);
    expect(resolveTermQuery(index, "  고객 ")).toEqual([{ kind: "word", name: "고객", physical: "CUST" }]);
  });
  it("returns both when a term and a word share a name", () => {
    expect(resolveTermQuery(index, "주소")).toEqual([
      { kind: "term", name: "주소", physical: "ADDR" },
      { kind: "word", name: "주소", physical: "ADDR" },
    ]);
  });
  it("returns nothing for text that is no term or word", () => {
    expect(resolveTermQuery(index, "orders")).toEqual([]);
    expect(resolveTermQuery(index, "")).toEqual([]);
  });
});
