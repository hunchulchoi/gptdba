import type { GlossaryDomainDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto, NamingRule } from "../api/contracts";
import { compareDataType, describeType, parseDataType } from "./glossaryTypes";

/** Words, domains and terms in lookup form. Build once per glossary version; checks are then plain map lookups. */
export interface GlossaryIndex {
  /** No words registered: naming checks are off. */
  empty: boolean;
  byAbbreviation: Map<string, GlossaryWordDto>;
  bySynonym: Map<string, GlossaryWordDto>;
  wordsByName: Map<string, GlossaryWordDto>;
  termsByColumn: Map<string, { term: GlossaryTermDto; domain?: GlossaryDomainDto }>;
  termsByName: Map<string, GlossaryTermDto>;
  /** Memo of the edit-distance search of an unknown token. */
  suggestions: Map<string, GlossaryWordDto[]>;
  /** Words ordered by abbreviation. */
  abbreviations: GlossaryWordDto[];
}

export function buildGlossaryIndex(glossary: Pick<GlossaryResponse, "words" | "domains" | "terms">): GlossaryIndex {
  const domains = new Map(glossary.domains.map((domain) => [domain.id, domain]));
  const index: GlossaryIndex = {
    empty: glossary.words.length === 0,
    byAbbreviation: new Map(),
    bySynonym: new Map(),
    wordsByName: new Map(),
    termsByColumn: new Map(),
    termsByName: new Map(),
    suggestions: new Map(),
    abbreviations: [...glossary.words].sort((a, b) => (a.abbreviation < b.abbreviation ? -1 : a.abbreviation > b.abbreviation ? 1 : 0)),
  };
  for (const word of glossary.words) {
    index.byAbbreviation.set(word.abbreviation, word);
    index.wordsByName.set(word.name, word);
    for (const synonym of word.synonyms) {
      index.bySynonym.set(synonym, word);
    }
  }
  for (const term of glossary.terms) {
    const domain = term.domainId === undefined ? undefined : domains.get(term.domainId);
    index.termsByColumn.set(term.columnName, { term, ...(domain ? { domain } : {}) });
    index.termsByName.set(term.name, term);
  }
  return index;
}

/**
 * Name tokens (upper case): split on `_`, `-`, `.`, spaces and camelCase boundaries; a token of digits only joins the
 * token before it (`ADDR_1` -> `ADDR1`, the serial of ADDR). A leading number stays a token of its own.
 */
export function tokenizeForNaming(name: string): string[] {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[_\-.\s]+/)
    .filter((part) => part !== "")
    .map((part) => part.toUpperCase());
  const tokens: string[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part) && tokens.length > 0) {
      tokens[tokens.length - 1] += part;
    } else {
      tokens.push(part);
    }
  }
  return tokens;
}

export interface NamingFinding {
  rule: NamingRule;
  severity: "error" | "warning";
  /** Korean, one line. */
  message: string;
  suggestion?: string;
}

type Classified = { kind: "standard"; word: GlossaryWordDto; serial: string } | { kind: "synonym"; word: GlossaryWordDto; serial: string } | { kind: "unknown" };

/** Exact abbreviation or synonym first (so `MM2` stays a word); then the same without trailing digits (a serial). */
function classify(token: string, index: GlossaryIndex): Classified {
  const exact = index.byAbbreviation.get(token);
  if (exact) return { kind: "standard", word: exact, serial: "" };
  const synonym = index.bySynonym.get(token);
  if (synonym) return { kind: "synonym", word: synonym, serial: "" };
  const serial = /^(.*[^0-9])(\d+)$/.exec(token);
  if (serial) {
    const word = index.byAbbreviation.get(serial[1]);
    if (word) return { kind: "standard", word, serial: serial[2] };
    const synonymWord = index.bySynonym.get(serial[1]);
    if (synonymWord) return { kind: "synonym", word: synonymWord, serial: serial[2] };
  }
  return { kind: "unknown" };
}

const MAX_SUGGESTIONS = 3;

/** Levenshtein distance, or `limit + 1` as soon as it must exceed `limit`. */
function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      current.push(value);
      best = Math.min(best, value);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

/** Up to three abbreviations within two edits (one for tokens of up to three characters), closest first. */
function similarWords(token: string, index: GlossaryIndex): GlossaryWordDto[] {
  const base = token.replace(/\d+$/, "") || token;
  const memo = index.suggestions.get(base);
  if (memo) return memo;
  const limit = base.length <= 3 ? 1 : 2;
  const found = index.abbreviations
    .map((word) => ({ word, distance: editDistance(base, word.abbreviation, limit) }))
    .filter((entry) => entry.distance <= limit)
    .sort((a, b) => a.distance - b.distance || (a.word.abbreviation < b.word.abbreviation ? -1 : 1))
    .slice(0, MAX_SUGGESTIONS)
    .map((entry) => entry.word);
  index.suggestions.set(base, found);
  return found;
}

const unique = <T>(items: T[]): T[] => [...new Set(items)];

/**
 * Checks a column name and type against the glossary (GPTWEB-28 §3). Rules apply in order: non-standard words, unknown
 * words; only when every token is standard is the whole name compared with the terms (domain mismatch, unregistered
 * term). An empty result means the column complies. An empty glossary checks nothing.
 */
export function checkColumnNaming(column: { name: string; dataType: string }, index: GlossaryIndex): NamingFinding[] {
  const tokens = tokenizeForNaming(column.name);
  if (index.empty || tokens.length === 0) {
    return [];
  }
  const classified = tokens.map((token) => ({ token, result: classify(token, index) }));
  const findings: NamingFinding[] = [];

  const synonyms = unique(classified.filter((entry) => entry.result.kind === "synonym").map((entry) => entry.token)).map((token) => {
    const result = classified.find((entry) => entry.token === token)?.result as Extract<Classified, { kind: "synonym" }>;
    return { token, standard: `${result.word.abbreviation}${result.serial}`, word: result.word };
  });
  if (synonyms.length > 0) {
    findings.push({
      rule: "NON_STANDARD_WORD",
      severity: "error",
      message: synonyms.map((s) => `"${s.token}"는 비표준 단어입니다 → "${s.standard}"(${s.word.name})`).join("; "),
      suggestion: unique(synonyms.map((s) => s.standard)).join(", "),
    });
  }

  const unknowns = unique(classified.filter((entry) => entry.result.kind === "unknown").map((entry) => entry.token));
  if (unknowns.length > 0) {
    const parts = unknowns.map((token) => ({ token, similar: similarWords(token, index) }));
    const suggested = unique(parts.flatMap((part) => part.similar.map((word) => word.abbreviation)));
    findings.push({
      rule: "UNKNOWN_WORD",
      severity: "error",
      message: parts.map((part) => `"${part.token}"는 표준 단어 사전에 없습니다${part.similar.length > 0 ? ` → 비슷한 약어: ${part.similar.map((word) => `"${word.abbreviation}"(${word.name})`).join(", ")}` : ""}`).join("; "),
      ...(suggested.length > 0 ? { suggestion: suggested.join(", ") } : {}),
    });
  }
  if (findings.length > 0) {
    return findings;
  }

  const name = tokens.join("_");
  const stripped = classified.map((entry) => (entry.result.kind === "standard" ? entry.result.word.abbreviation : entry.token)).join("_");
  const hit = index.termsByColumn.get(name) ?? index.termsByColumn.get(stripped);
  if (!hit) {
    const words = classified.map((entry) => (entry.result.kind === "standard" ? entry.result.word.name : entry.token));
    return [{ rule: "UNREGISTERED_TERM", severity: "warning", message: `"${name}"는 표준 용어로 등록되어 있지 않습니다 (단어 조합: ${words.join(" + ")})` }];
  }
  const { term, domain } = hit;
  if (!domain) {
    return [];
  }
  const parsed = parseDataType(column.dataType);
  if (compareDataType(parsed, domain).match) {
    return [];
  }
  const expected = describeType({ family: domain.dataType, ...(domain.length === undefined ? {} : { length: domain.length }), ...(domain.scale === undefined ? {} : { scale: domain.scale }) });
  const note = parsed.length === undefined && domain.length !== undefined ? " (수집된 타입에 길이 정보가 없어 길이는 비교하지 못하고 타입 계열만 비교했습니다)" : "";
  return [
    {
      rule: "DOMAIN_MISMATCH",
      severity: "error",
      message: `"${name}"(${term.name})의 타입 ${describeType(parsed)}이(가) 표준 도메인 "${domain.name}"(${expected})과 다릅니다${note}`,
      suggestion: `${domain.name} = ${expected}`,
    },
  ];
}

export interface ResolvedTermDto {
  kind: "term" | "word";
  name: string;
  physical: string;
}

/** The terms and words whose Korean name is exactly `query` (trimmed), as physical names: a term's column name, a word's abbreviation. */
export function resolveTermQuery(index: GlossaryIndex, query: string): ResolvedTermDto[] {
  const name = query.trim();
  if (name === "") {
    return [];
  }
  const out: ResolvedTermDto[] = [];
  const term = index.termsByName.get(name);
  if (term) out.push({ kind: "term", name: term.name, physical: term.columnName });
  const word = index.wordsByName.get(name);
  if (word) out.push({ kind: "word", name: word.name, physical: word.abbreviation });
  return out;
}
