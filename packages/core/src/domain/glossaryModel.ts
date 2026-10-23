import { randomUUID } from "node:crypto";
import type { GlossaryDomainDto, GlossaryImportResultDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto } from "../api/contracts";
import { ConflictError, InUseError, InvalidArgumentError, NotFoundError, VersionConflictError } from "../errors";
import { normalizeDomainType } from "./glossaryTypes";

/** Sizes the dictionary accepts (GPTWEB-28 §1-2). */
export const MAX_GLOSSARY_NAME = 200;
export const MAX_GLOSSARY_TEXT = 2000;
export const MAX_GLOSSARY_SYNONYMS = 50;
export const MAX_TERM_WORDS = 30;
/** Rows per sheet of an import. */
export const MAX_IMPORT_ROWS = 20_000;

const ABBREVIATION = /^[A-Z0-9]{1,64}$/;

export interface GlossaryWordInput {
  name: string;
  abbreviation: string;
  englishName?: string;
  description?: string;
  synonyms?: string[];
  isClassWord?: boolean;
}
export interface GlossaryDomainInput {
  name: string;
  group?: string;
  dataType: string;
  length?: number | null;
  scale?: number | null;
  description?: string;
}
export interface GlossaryTermInput {
  name: string;
  columnName?: string;
  wordIds: string[];
  domainId?: string | null;
  description?: string;
}

type WordFields = Omit<GlossaryWordDto, "id" | "version">;
type DomainFields = Omit<GlossaryDomainDto, "id" | "version">;
type TermFields = Omit<GlossaryTermDto, "id" | "version">;

// ── normalization ───────────────────────────────────────────────────────────────────────────────────────────────

function text(value: unknown, label: string, max: number, required: boolean): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) throw new InvalidArgumentError(`${label} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new InvalidArgumentError(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed === "" && required) throw new InvalidArgumentError(`${label} is required`);
  if (Array.from(trimmed).length > max) throw new InvalidArgumentError(`${label} must be at most ${max} characters`);
  return trimmed === "" ? undefined : trimmed;
}

function upperToken(value: unknown, label: string): string {
  const token = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!ABBREVIATION.test(token)) throw new InvalidArgumentError(`${label} must be 1 to 64 letters or digits (no "_" or spaces)`);
  return token;
}

export function normalizeWordInput(input: GlossaryWordInput): WordFields {
  const name = text(input.name, "name", MAX_GLOSSARY_NAME, true) as string;
  const abbreviation = upperToken(input.abbreviation, "abbreviation");
  const rawSynonyms = input.synonyms ?? [];
  if (!Array.isArray(rawSynonyms) || rawSynonyms.length > MAX_GLOSSARY_SYNONYMS) throw new InvalidArgumentError(`synonyms must be a list of at most ${MAX_GLOSSARY_SYNONYMS}`);
  const synonyms = [...new Set(rawSynonyms.filter((s) => !(typeof s === "string" && s.trim() === "")).map((s) => upperToken(s, "synonym")))];
  if (synonyms.includes(abbreviation)) throw new InvalidArgumentError("A synonym must differ from the abbreviation");
  if (input.isClassWord !== undefined && typeof input.isClassWord !== "boolean") throw new InvalidArgumentError("isClassWord must be a boolean");
  const englishName = text(input.englishName, "englishName", MAX_GLOSSARY_NAME, false);
  const description = text(input.description, "description", MAX_GLOSSARY_TEXT, false);
  return { name, abbreviation, ...(englishName === undefined ? {} : { englishName }), ...(description === undefined ? {} : { description }), synonyms, isClassWord: input.isClassWord ?? false };
}

export function normalizeDomainInput(input: GlossaryDomainInput): DomainFields {
  const name = text(input.name, "name", MAX_GLOSSARY_NAME, true) as string;
  const group = text(input.group, "group", MAX_GLOSSARY_NAME, false) ?? "";
  const type = normalizeDomainType({ dataType: input.dataType, length: input.length ?? undefined, scale: input.scale ?? undefined });
  const description = text(input.description, "description", MAX_GLOSSARY_TEXT, false);
  return { name, group, ...type, ...(description === undefined ? {} : { description }) };
}

export function normalizeTermInput(input: GlossaryTermInput): TermFields & { columnName: string | undefined } {
  const name = text(input.name, "name", MAX_GLOSSARY_NAME, true) as string;
  if (!Array.isArray(input.wordIds) || input.wordIds.length === 0 || input.wordIds.length > MAX_TERM_WORDS || input.wordIds.some((id) => typeof id !== "string" || id === "")) {
    throw new InvalidArgumentError(`wordIds must list 1 to ${MAX_TERM_WORDS} words`);
  }
  const rawColumn = typeof input.columnName === "string" ? input.columnName.trim() : "";
  const columnName = rawColumn === "" ? undefined : rawColumn.toUpperCase();
  const description = text(input.description, "description", MAX_GLOSSARY_TEXT, false);
  return {
    name,
    columnName: columnName as string,
    wordIds: [...input.wordIds],
    ...(input.domainId === undefined || input.domainId === null ? {} : { domainId: input.domainId }),
    ...(description === undefined ? {} : { description }),
  };
}

// ── validation of a whole glossary ──────────────────────────────────────────────────────────────────────────────

export interface GlossaryIssue {
  sheet: "단어" | "도메인" | "용어";
  /** Id of the offending entity. */
  id: string;
  message: string;
  /** A uniqueness collision (409 when it comes from a single edit) rather than an invalid value (400). */
  duplicate: boolean;
  /** The term refers to a word that is not in the glossary. */
  missingWord?: true;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Joined abbreviations of a term's words, or undefined when a word is missing. */
export function termColumnName(wordIds: string[], words: Map<string, GlossaryWordDto>): string | undefined {
  const parts: string[] = [];
  for (const id of wordIds) {
    const word = words.get(id);
    if (!word) return undefined;
    parts.push(word.abbreviation);
  }
  return parts.join("_");
}

/** Consistency rules of §1: unique names, abbreviations, column names; synonyms clash-free; term column name = abbreviations joined. */
export function validateGlossary(state: Pick<GlossaryResponse, "words" | "domains" | "terms">): GlossaryIssue[] {
  const issues: GlossaryIssue[] = [];
  const words = new Map(state.words.map((word) => [word.id, word]));
  const domains = new Map(state.domains.map((domain) => [domain.id, domain]));

  const seenWordName = new Map<string, string>();
  const seenAbbreviation = new Map<string, string>();
  for (const word of state.words) {
    if (seenWordName.has(word.name)) issues.push({ sheet: "단어", id: word.id, message: `단어 이름 "${word.name}"이(가) 중복됩니다`, duplicate: true });
    seenWordName.set(word.name, word.id);
    if (seenAbbreviation.has(word.abbreviation)) issues.push({ sheet: "단어", id: word.id, message: `영문약어 "${word.abbreviation}"이(가) 중복됩니다`, duplicate: true });
    seenAbbreviation.set(word.abbreviation, word.id);
  }
  const owners = new Map<string, GlossaryWordDto[]>(); // abbreviation or synonym -> words that use it
  for (const word of state.words) {
    for (const token of new Set([word.abbreviation, ...word.synonyms])) {
      owners.set(token, [...(owners.get(token) ?? []), word]);
    }
  }
  for (const [token, list] of owners) {
    if (list.length < 2) continue;
    // Two equal abbreviations are reported above. A synonym that meets another word's abbreviation or synonym is blamed on the synonym's word.
    const holders = list.filter((word) => word.abbreviation !== token);
    const blamed = holders.length === list.length ? holders.slice(1) : holders;
    for (const word of blamed) {
      const other = list.find((candidate) => candidate !== word) as GlossaryWordDto;
      issues.push({ sheet: "단어", id: word.id, message: `"${token}"은(는) 단어 "${other.name}"의 약어나 동의어와 겹칩니다`, duplicate: true });
    }
  }

  const seenDomain = new Set<string>();
  for (const domain of state.domains) {
    if (seenDomain.has(domain.name)) issues.push({ sheet: "도메인", id: domain.id, message: `도메인 이름 "${domain.name}"이(가) 중복됩니다`, duplicate: true });
    seenDomain.add(domain.name);
  }

  const seenTerm = new Set<string>();
  const seenColumn = new Set<string>();
  for (const term of state.terms) {
    if (seenTerm.has(term.name)) issues.push({ sheet: "용어", id: term.id, message: `용어 이름 "${term.name}"이(가) 중복됩니다`, duplicate: true });
    seenTerm.add(term.name);
    if (seenColumn.has(term.columnName)) issues.push({ sheet: "용어", id: term.id, message: `컬럼명 "${term.columnName}"이(가) 중복됩니다`, duplicate: true });
    seenColumn.add(term.columnName);
    const expected = termColumnName(term.wordIds, words);
    if (expected === undefined) issues.push({ sheet: "용어", id: term.id, message: `용어 "${term.name}"의 구성 단어가 사전에 없습니다`, duplicate: false, missingWord: true });
    else if (expected !== term.columnName) issues.push({ sheet: "용어", id: term.id, message: `용어 "${term.name}"의 컬럼명 "${term.columnName}"이(가) 구성 단어의 약어를 이은 "${expected}"와 다릅니다`, duplicate: false });
    if (term.domainId !== undefined && !domains.has(term.domainId)) issues.push({ sheet: "용어", id: term.id, message: `용어 "${term.name}"의 도메인이 사전에 없습니다`, duplicate: false });
  }
  return issues;
}

// ── changes ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GlossaryChange {
  words: { upsert: GlossaryWordDto[]; remove: string[] };
  domains: { upsert: GlossaryDomainDto[]; remove: string[] };
  terms: { upsert: GlossaryTermDto[]; remove: string[] };
}

export const emptyChange = (): GlossaryChange => ({ words: { upsert: [], remove: [] }, domains: { upsert: [], remove: [] }, terms: { upsert: [], remove: [] } });

export function isEmptyChange(change: GlossaryChange): boolean {
  return Object.values(change).every((part) => part.upsert.length === 0 && part.remove.length === 0);
}

export function sortGlossary<T extends Pick<GlossaryResponse, "words" | "domains" | "terms">>(state: T): T {
  const order = (a: { name: string; id: string }, b: { name: string; id: string }) => byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id);
  return { ...state, words: [...state.words].sort(order), domains: [...state.domains].sort(order), terms: [...state.terms].sort(order) };
}

/** The state after a change (what a repository holds once it is applied). */
export function applyChange(state: GlossaryResponse, change: GlossaryChange): GlossaryResponse {
  const merge = <T extends { id: string }>(items: T[], part: { upsert: T[]; remove: string[] }): T[] => {
    const removed = new Set(part.remove);
    const replaced = new Map(part.upsert.map((item) => [item.id, item]));
    const kept = items.filter((item) => !removed.has(item.id)).map((item) => replaced.get(item.id) ?? item);
    const known = new Set(items.map((item) => item.id));
    return [...kept, ...part.upsert.filter((item) => !known.has(item.id))];
  };
  const next = { words: merge(state.words, change.words), domains: merge(state.domains, change.domains), terms: merge(state.terms, change.terms), glossaryVersion: state.glossaryVersion + (isEmptyChange(change) ? 0 : 1) };
  return sortGlossary(next);
}

/** Terms whose column name must follow a word whose abbreviation changed (they are not part of the same request). */
function cascadeColumnNames(terms: GlossaryTermDto[], words: Map<string, GlossaryWordDto>, skip: Set<string>): GlossaryTermDto[] {
  const out: GlossaryTermDto[] = [];
  for (const term of terms) {
    if (skip.has(term.id)) continue;
    const expected = termColumnName(term.wordIds, words);
    if (expected !== undefined && expected !== term.columnName) out.push({ ...term, columnName: expected, version: term.version + 1 });
  }
  return out;
}

export type GlossaryKind = "word" | "domain" | "term";
export type GlossaryMutation =
  | { kind: "word"; op: "create"; input: GlossaryWordInput }
  | { kind: "word"; op: "update"; id: string; input: GlossaryWordInput; expectedVersion: number }
  | { kind: "domain"; op: "create"; input: GlossaryDomainInput }
  | { kind: "domain"; op: "update"; id: string; input: GlossaryDomainInput; expectedVersion: number }
  | { kind: "term"; op: "create"; input: GlossaryTermInput }
  | { kind: "term"; op: "update"; id: string; input: GlossaryTermInput; expectedVersion: number }
  | { kind: GlossaryKind; op: "delete"; id: string; expectedVersion?: number };

const LABEL: Record<GlossaryKind, string> = { word: "glossary word", domain: "glossary domain", term: "glossary term" };

function check(state: Pick<GlossaryResponse, "words" | "domains" | "terms">): void {
  const [issue] = validateGlossary(state);
  if (issue) {
    throw issue.duplicate ? new ConflictError(issue.message) : new InvalidArgumentError(issue.message);
  }
}

/**
 * Applies one CRUD request to the current glossary in memory and returns what changed (GPTWEB-28 §1). Throws
 * NotFoundError, VersionConflictError, ConflictError (a name, abbreviation or column name is taken), InUseError (a
 * word that terms use) or InvalidArgumentError. Repositories run it under their write lock and then store the change.
 */
export function applyGlossaryMutation(state: GlossaryResponse, mutation: GlossaryMutation, makeId: () => string = randomUUID): { change: GlossaryChange; result?: GlossaryWordDto | GlossaryDomainDto | GlossaryTermDto } {
  const change = emptyChange();
  const words = new Map(state.words.map((word) => [word.id, word]));

  const existing = (): { version: number } => {
    const id = (mutation as { id: string }).id;
    const list = (mutation.kind === "word" ? state.words : mutation.kind === "domain" ? state.domains : state.terms) as { id: string; version: number }[];
    const found = list.find((item) => item.id === id);
    if (!found) throw new NotFoundError(LABEL[mutation.kind], id);
    const expected = "expectedVersion" in mutation ? mutation.expectedVersion : undefined;
    if (expected !== undefined && expected !== found.version) throw new VersionConflictError(`${LABEL[mutation.kind]} ${id}`, expected, found.version);
    return found;
  };

  if (mutation.op === "delete") {
    existing();
    if (mutation.kind === "word") {
      const users = state.terms.filter((term) => term.wordIds.includes(mutation.id));
      if (users.length > 0) throw new InUseError(LABEL.word, users.map((term) => term.name));
      change.words.remove.push(mutation.id);
    } else if (mutation.kind === "domain") {
      change.domains.remove.push(mutation.id);
      change.terms.upsert.push(...state.terms.filter((term) => term.domainId === mutation.id).map((term) => withoutDomain(term)));
    } else {
      change.terms.remove.push(mutation.id);
    }
    return { change };
  }

  let result: GlossaryWordDto | GlossaryDomainDto | GlossaryTermDto;
  const updating = mutation.op === "update" ? existing() : undefined;
  const id = mutation.op === "update" ? mutation.id : makeId();
  const version = updating ? updating.version + 1 : 1;
  let next: Pick<GlossaryResponse, "words" | "domains" | "terms"> = state;
  const replaceIn = <T extends { id: string }>(list: T[], item: T): T[] => (updating ? list.map((entry) => (entry.id === item.id ? item : entry)) : [...list, item]);

  if (mutation.kind === "word") {
    const word: GlossaryWordDto = { id, ...normalizeWordInput(mutation.input), version };
    change.words.upsert.push(word);
    words.set(id, word);
    const cascaded = cascadeColumnNames(state.terms, words, new Set());
    change.terms.upsert.push(...cascaded);
    const cascadedById = new Map(cascaded.map((term) => [term.id, term]));
    next = { ...state, words: replaceIn(state.words, word), terms: state.terms.map((term) => cascadedById.get(term.id) ?? term) };
    result = word;
  } else if (mutation.kind === "domain") {
    const domain: GlossaryDomainDto = { id, ...normalizeDomainInput(mutation.input), version };
    change.domains.upsert.push(domain);
    next = { ...state, domains: replaceIn(state.domains, domain) };
    result = domain;
  } else {
    const fields = normalizeTermInput(mutation.input);
    const derived = termColumnName(fields.wordIds, words);
    if (derived === undefined) throw new InvalidArgumentError("wordIds refer to a word that does not exist");
    const term: GlossaryTermDto = { id, ...fields, columnName: fields.columnName ?? derived, version };
    change.terms.upsert.push(term);
    next = { ...state, terms: replaceIn(state.terms, term) };
    result = term;
  }
  check(next);
  return { change, result };
}

function withoutDomain(term: GlossaryTermDto): GlossaryTermDto {
  const { domainId: _domainId, ...rest } = term;
  void _domainId;
  return { ...rest, version: term.version + 1 };
}

// ── import ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type ImportSheet = "단어" | "도메인" | "용어";
export interface ImportRow<T> {
  /** 1-based spreadsheet row (the header is row 1), for error messages. */
  row: number;
  input: T;
}
export interface GlossaryTermImport {
  name: string;
  columnName?: string;
  /** Korean names of the words, in order. */
  wordNames: string[];
  domainName?: string;
  description?: string;
}
/** A parsed import file. A missing list means "this kind is not in the file": merge and replace leave it alone. */
export interface GlossaryImportData {
  words?: ImportRow<GlossaryWordInput>[];
  domains?: ImportRow<GlossaryDomainInput>[];
  terms?: ImportRow<GlossaryTermImport>[];
  /** Problems already found while reading the file (cell values, headers). */
  errors?: GlossaryImportResultDto["errors"];
}
export type GlossaryImportMode = "merge" | "replace";

export interface GlossaryImportPlan {
  result: Omit<GlossaryImportResultDto, "dryRun">;
  /** Empty when there are errors. */
  change: GlossaryChange;
}

const sameWord = (a: WordFields, b: WordFields): boolean =>
  a.name === b.name && a.abbreviation === b.abbreviation && a.englishName === b.englishName && a.description === b.description && a.isClassWord === b.isClassWord && a.synonyms.join(",") === b.synonyms.join(",");
const sameDomain = (a: DomainFields, b: DomainFields): boolean =>
  a.name === b.name && a.group === b.group && a.dataType === b.dataType && a.length === b.length && a.scale === b.scale && a.description === b.description;
const sameTerm = (a: TermFields, b: TermFields): boolean => a.name === b.name && a.columnName === b.columnName && a.wordIds.join(",") === b.wordIds.join(",") && a.domainId === b.domainId && a.description === b.description;

const counts = () => ({ words: 0, domains: 0, terms: 0 });
const MAX_ERRORS = 200;

/**
 * Plans a CSV / xlsx import against the current glossary without touching it (GPTWEB-28 §2): which items are added,
 * updated and (replace) removed, and every row-level problem. Any error means nothing is applied. Existing items that
 * the import makes inconsistent are reported with row 0. Keys: word and term by Korean name, domain by name.
 */
export function planGlossaryImport(state: GlossaryResponse, data: GlossaryImportData, mode: GlossaryImportMode, makeId: () => string = randomUUID): GlossaryImportPlan {
  const errors: GlossaryImportResultDto["errors"] = [...(data.errors ?? [])];
  const rowOf = new Map<string, { sheet: ImportSheet; row: number }>();
  const result = { added: counts(), updated: counts(), removed: counts() };
  const change = emptyChange();
  const fail = (sheet: ImportSheet, row: number, message: string) => {
    if (errors.length < MAX_ERRORS) errors.push({ sheet, row, message });
  };

  // Words
  let words = state.words;
  if (data.words) {
    const existing = new Map(state.words.map((word) => [word.name, word]));
    const seen = new Set<string>();
    const kept = new Set<string>();
    const next: GlossaryWordDto[] = [];
    for (const { row, input } of data.words) {
      let fields: WordFields;
      try {
        fields = normalizeWordInput(input);
      } catch (error) {
        fail("단어", row, (error as Error).message);
        continue;
      }
      if (seen.has(fields.name)) {
        fail("단어", row, `단어 "${fields.name}"이(가) 파일에 두 번 있습니다`);
        continue;
      }
      seen.add(fields.name);
      const current = existing.get(fields.name);
      if (!current) {
        const word = { id: makeId(), ...fields, version: 1 };
        next.push(word);
        change.words.upsert.push(word);
        result.added.words += 1;
        rowOf.set(word.id, { sheet: "단어", row });
      } else {
        kept.add(current.id);
        rowOf.set(current.id, { sheet: "단어", row });
        if (sameWord(current, fields)) {
          next.push(current);
        } else {
          const word = { id: current.id, ...fields, version: current.version + 1 };
          next.push(word);
          change.words.upsert.push(word);
          result.updated.words += 1;
        }
      }
    }
    const untouched = state.words.filter((word) => !seen.has(word.name));
    if (mode === "replace") {
      for (const word of untouched) {
        change.words.remove.push(word.id);
        result.removed.words += 1;
      }
      words = next;
    } else {
      words = [...untouched, ...next];
    }
  }

  // Domains
  let domains = state.domains;
  const removedDomains = new Set<string>();
  if (data.domains) {
    const existing = new Map(state.domains.map((domain) => [domain.name, domain]));
    const seen = new Set<string>();
    const next: GlossaryDomainDto[] = [];
    for (const { row, input } of data.domains) {
      let fields: DomainFields;
      try {
        fields = normalizeDomainInput(input);
      } catch (error) {
        fail("도메인", row, (error as Error).message);
        continue;
      }
      if (seen.has(fields.name)) {
        fail("도메인", row, `도메인 "${fields.name}"이(가) 파일에 두 번 있습니다`);
        continue;
      }
      seen.add(fields.name);
      const current = existing.get(fields.name);
      if (!current) {
        const domain = { id: makeId(), ...fields, version: 1 };
        next.push(domain);
        change.domains.upsert.push(domain);
        result.added.domains += 1;
        rowOf.set(domain.id, { sheet: "도메인", row });
      } else if (sameDomain(current, fields)) {
        next.push(current);
      } else {
        const domain = { id: current.id, ...fields, version: current.version + 1 };
        next.push(domain);
        change.domains.upsert.push(domain);
        result.updated.domains += 1;
        rowOf.set(domain.id, { sheet: "도메인", row });
      }
    }
    const untouched = state.domains.filter((domain) => !seen.has(domain.name));
    if (mode === "replace") {
      for (const domain of untouched) {
        change.domains.remove.push(domain.id);
        removedDomains.add(domain.id);
        result.removed.domains += 1;
      }
      domains = next;
    } else {
      domains = [...untouched, ...next];
    }
  }

  // Terms
  const wordsByName = new Map(words.map((word) => [word.name, word]));
  const wordsById = new Map(words.map((word) => [word.id, word]));
  const domainsByName = new Map(domains.map((domain) => [domain.name, domain]));
  let terms = state.terms;
  const importedTermIds = new Set<string>();
  if (data.terms) {
    const existing = new Map(state.terms.map((term) => [term.name, term]));
    const seen = new Set<string>();
    const next: GlossaryTermDto[] = [];
    for (const { row, input } of data.terms) {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name === "") {
        fail("용어", row, "name is required");
        continue;
      }
      if (seen.has(name)) {
        fail("용어", row, `용어 "${name}"이(가) 파일에 두 번 있습니다`);
        continue;
      }
      seen.add(name);
      const missing = input.wordNames.filter((wordName) => !wordsByName.has(wordName));
      if (input.wordNames.length === 0) {
        fail("용어", row, "구성단어가 비어 있습니다");
        continue;
      }
      if (missing.length > 0) {
        fail("용어", row, `사전에 없는 단어: ${missing.map((m) => `"${m}"`).join(", ")}`);
        continue;
      }
      let domainId: string | undefined;
      if (input.domainName !== undefined && input.domainName !== "") {
        const domain = domainsByName.get(input.domainName);
        if (!domain) {
          fail("용어", row, `사전에 없는 도메인: "${input.domainName}"`);
          continue;
        }
        domainId = domain.id;
      }
      let fields: TermFields;
      try {
        const normalized = normalizeTermInput({ name, ...(input.columnName === undefined ? {} : { columnName: input.columnName }), wordIds: input.wordNames.map((wordName) => (wordsByName.get(wordName) as GlossaryWordDto).id), ...(domainId === undefined ? {} : { domainId }), ...(input.description === undefined ? {} : { description: input.description }) });
        const derived = termColumnName(normalized.wordIds, wordsById) as string;
        fields = { ...normalized, columnName: normalized.columnName ?? derived };
      } catch (error) {
        fail("용어", row, (error as Error).message);
        continue;
      }
      const current = existing.get(name);
      if (!current) {
        const term = { id: makeId(), ...fields, version: 1 };
        next.push(term);
        change.terms.upsert.push(term);
        importedTermIds.add(term.id);
        result.added.terms += 1;
        rowOf.set(term.id, { sheet: "용어", row });
      } else {
        importedTermIds.add(current.id);
        rowOf.set(current.id, { sheet: "용어", row });
        if (sameTerm(current, fields)) {
          next.push(current);
        } else {
          const term = { id: current.id, ...fields, version: current.version + 1 };
          next.push(term);
          change.terms.upsert.push(term);
          result.updated.terms += 1;
        }
      }
    }
    const untouched = state.terms.filter((term) => !seen.has(term.name));
    if (mode === "replace") {
      for (const term of untouched) {
        change.terms.remove.push(term.id);
        result.removed.terms += 1;
      }
      terms = next;
    } else {
      terms = [...untouched, ...next];
    }
  }

  // Terms outside the file follow their words (column names) and domains (a removed domain is cleared).
  const upserted = new Map(change.terms.upsert.map((term) => [term.id, term]));
  const removedTerms = new Set(change.terms.remove);
  const final: GlossaryTermDto[] = [];
  for (const term of terms) {
    if (removedTerms.has(term.id)) continue;
    let current = upserted.get(term.id) ?? term;
    if (!importedTermIds.has(term.id)) {
      let adjusted = current;
      if (adjusted.domainId !== undefined && removedDomains.has(adjusted.domainId)) adjusted = withoutDomain(adjusted);
      const expected = termColumnName(adjusted.wordIds, wordsById);
      if (expected !== undefined && expected !== adjusted.columnName) adjusted = { ...adjusted, columnName: expected, version: adjusted.version + 1 };
      if (adjusted !== current) {
        // Count a term once as updated, whether the file or this cascade changed it.
        if (!upserted.has(term.id)) {
          result.updated.terms += 1;
        }
        upserted.set(term.id, adjusted);
        current = adjusted;
      }
    }
    final.push(current);
  }
  change.terms.upsert = [...upserted.values()];

  // A word that a remaining term still uses cannot be removed.
  let inUse = false;
  for (const wordId of change.words.remove) {
    const users = final.filter((term) => term.wordIds.includes(wordId));
    if (users.length > 0) {
      inUse = true;
      const word = state.words.find((candidate) => candidate.id === wordId) as GlossaryWordDto;
      fail("단어", 0, `단어 "${word.name}"은(는) 용어 ${users.slice(0, 3).map((term) => `"${term.name}"`).join(", ")}${users.length > 3 ? " 등" : ""}에서 쓰고 있어 지울 수 없습니다 (IN_USE)`);
    }
  }

  // Whole-glossary consistency.
  for (const issue of validateGlossary({ words, domains, terms: final })) {
    if (inUse && issue.missingWord) continue; // already explained by the IN_USE error
    const at = rowOf.get(issue.id);
    fail(at?.sheet ?? issue.sheet, at?.row ?? 0, at ? issue.message : `기존 항목: ${issue.message}`);
  }
  return { result: { ...result, errors }, change: errors.length > 0 ? emptyChange() : change };
}
