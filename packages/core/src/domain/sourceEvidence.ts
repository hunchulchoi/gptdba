import type {
  EvidenceReferenceDto,
  EvidenceStatementDto,
  EvidenceStatementKind,
  EvidenceStatus,
  EvidenceUnitDto,
  SourceEvidenceDto,
} from "../api/contracts";
import type { ReferenceDialect, ReferenceScanner } from "./referenceParser";
import type { SchemaObjectKind } from "./types";

/**
 * Source / dependency evidence (GPTWEB-32, docs/decisions/gptweb-32-source-evidence.md). Pure and deterministic:
 * the caller reads the source and computes the hash; this module only turns text into redacted evidence.
 * It never executes or interprets source text (static token scan), and nothing it returns contains raw source:
 * snippets and comments pass through `redactSourceText`.
 */

/** Bump when the extraction changes what it records; stored evidence with an older version is shown as stale. */
export const EVIDENCE_EXTRACTOR_VERSION = 1;

export interface EvidenceLimits {
  /** Source bigger than this is cut (on a character boundary) and the evidence says `truncated`. */
  maxSourceBytes: number;
  maxUnits: number;
  maxStatementsPerUnit: number;
  snippetChars: number;
  maxCommentsPerUnit: number;
  commentChars: number;
  /** Serialized size of the evidence; trailing units are dropped to fit (status `partial`). */
  maxEvidenceBytes: number;
}

export const DEFAULT_EVIDENCE_LIMITS: Readonly<EvidenceLimits> = Object.freeze({
  maxSourceBytes: 262144,
  maxUnits: 50,
  maxStatementsPerUnit: 30,
  snippetChars: 300,
  maxCommentsPerUnit: 20,
  commentChars: 200,
  maxEvidenceBytes: 65536,
});

const MAX_LINES_PER_REFERENCE = 5;
const MAX_DYNAMIC_LINES_PER_UNIT = 50;

// ── redaction ─────────────────────────────────────────────────────────────

export interface RedactionResult {
  text: string;
  /** Literals and sensitive patterns removed. */
  redactions: number;
}

const QUOTED = `"(?:[^"]|"")*"|'(?:[^']|'')*'`;
const SECRET_KEY = `[\\w$#]*(?:password|passwd|pwd|secret|token|api_?key)[\\w$#]*`;
const IDENTIFIED_BY = /(\bidentified\s+by\s+)(?:(?:values|password)\s+)?(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|[^\s;,)]+)/gi;
const PASSWORD_LITERAL = /(\bpassword\s+)'(?:[^']|'')*'/gi;
// In code an unquoted value is an identifier (column, variable) unless it is a number; quoted and numeric values go.
const SECRET_ASSIGN_CODE = new RegExp(`(${SECRET_KEY}\\s*(?::=|=>|=))(\\s*)(?:${QUOTED}|[0-9][\\w.]*)`, "gi");
const SECRET_ASSIGN_COMMENT = new RegExp(`(${SECRET_KEY}\\s*(?::=|=>|=))(\\s*)(?:${QUOTED}|[^\\s,;)'"]+)`, "gi");

/** Personal-data patterns, most specific first. Applied to code and comments alike. */
const PII_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // e-mail
  /\b\d{6}-?[1-4]\d{6}\b/g, // resident registration number
  /\b01\d-?\d{3,4}-?\d{4}\b/g, // mobile phone
  /\b(?:\d{4}[- ]?){3}\d{4}\b/g, // card number
  /\b\d{9,}\b/g, // any long digit run (accounts, ids)
];

const LITERAL_PATTERNS: Record<ReferenceDialect, RegExp> = {
  postgres: new RegExp(
    [
      "--[^\\n]*",
      "/\\*[\\s\\S]*?(?:\\*/|$)",
      '"(?:[^"]|"")*"',
      "\\$([A-Za-z_][\\w]*)?\\$[\\s\\S]*?\\$\\1\\$",
      "\\$([A-Za-z_][\\w]*)?\\$[\\s\\S]*$",
      "(?<![\\w$])[eE]'(?:[^'\\\\]|\\\\[\\s\\S]|'')*(?:'|$)",
      "'(?:[^']|'')*(?:'|$)",
    ].join("|"),
    "g",
  ),
  oracle: new RegExp(
    [
      "--[^\\n]*",
      "/\\*[\\s\\S]*?(?:\\*/|$)",
      '"(?:[^"]|"")*"',
      // q'X...X' with paired brackets, or any other non-space delimiter closed by itself; unterminated runs to the end.
      "(?<![\\w$])[qQ]'(?:\\[[\\s\\S]*?(?:\\]'|$)|\\([\\s\\S]*?(?:\\)'|$)|\\{[\\s\\S]*?(?:\\}'|$)|<[\\s\\S]*?(?:>'|$)|([^\\s\\[({<])[\\s\\S]*?(?:\\1'|$))",
      "'(?:[^']|'')*(?:'|$)",
    ].join("|"),
    "g",
  ),
  mariadb: new RegExp(
    [
      "--(?=\\s|$)[^\\n]*",
      "#[^\\n]*",
      "/\\*[\\s\\S]*?(?:\\*/|$)",
      "`(?:[^`]|``)*`",
      "'(?:[^'\\\\]|\\\\[\\s\\S]|'')*(?:'|$)",
      '"(?:[^"\\\\]|\\\\[\\s\\S]|"")*(?:"|$)',
    ].join("|"),
    "g",
  ),
};

/**
 * Removes what must not be stored from a piece of source text (a statement start or a comment):
 * string literal contents become `'?'` (quoted identifiers stay), `IDENTIFIED BY x` and values assigned to
 * `password|passwd|pwd|secret|token|api_key` names become `***`, and personal data patterns (e-mail, resident
 * registration number, mobile phone, card number, 9+ digit runs) become `***`. `comment: true` is for comment
 * text: no literal handling (an apostrophe is just an apostrophe) and bare secret values are removed too.
 * Deterministic and idempotent.
 */
export function redactSourceText(text: string, dialect: ReferenceDialect, options: { comment?: boolean } = {}): RedactionResult {
  const comment = options.comment === true;
  let redactions = 0;
  const hit = (): void => {
    redactions += 1;
  };
  let out = text.replace(IDENTIFIED_BY, (_m, head: string) => (hit(), `${head}***`));
  out = out.replace(PASSWORD_LITERAL, (_m, head: string) => (hit(), `${head}***`));
  out = out.replace(comment ? SECRET_ASSIGN_COMMENT : SECRET_ASSIGN_CODE, (_m, head: string, space: string) => (hit(), `${head}${space}***`));
  if (!comment) {
    out = out.replace(LITERAL_PATTERNS[dialect], (match: string) => {
      const first = match[0]!;
      if (match.startsWith("--") || match.startsWith("/*") || (dialect === "mariadb" && first === "#")) {
        return " "; // a comment inside a statement: kept apart as a comment, not part of the snippet
      }
      if (first === "`" || (first === '"' && dialect !== "mariadb")) {
        return match; // quoted identifier
      }
      hit();
      return "'?'";
    });
  }
  for (const pattern of PII_PATTERNS) {
    out = out.replace(pattern, () => (hit(), "***"));
  }
  return { text: out, redactions };
}

// ── input / output ───────────────────────────────────────────────────────────

export interface EvidenceObject {
  id: string;
  schemaName: string;
  name: string;
  kind: SchemaObjectKind;
}

export interface ExtractSourceEvidenceInput {
  object: EvidenceObject;
  dialect: ReferenceDialect;
  /** The object's source text. Absent for kinds that have none (tables): the result is `no_source`. */
  source?: string;
  /** Targets of the catalog dependency edges of the object (GPTWEB-25), in their stored order. */
  catalogReferences: readonly string[];
  /** The collection's name index (`createReferenceScanner`), the same lexer GPTWEB-25 uses. */
  scanner: ReferenceScanner;
  limits?: Partial<EvidenceLimits>;
}

const dedupe = (ids: readonly string[], exclude?: string): string[] => [...new Set(ids)].filter((id) => id !== exclude);

/** Evidence for an object whose source could not be (or need not be) analysed: catalog references only. */
export function evidenceWithoutSource(input: { objectId: string; status: Exclude<EvidenceStatus, "complete" | "partial" | "truncated">; errorCode?: string; catalogReferences: readonly string[] }): SourceEvidenceDto {
  return {
    objectId: input.objectId,
    extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
    status: input.status,
    ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    references: dedupe(input.catalogReferences, input.objectId).map((objectId) => ({ objectId, origin: "catalog" as const, estimated: false, lines: [] })),
    units: [],
    redactions: 0,
  };
}

// ── extraction ───────────────────────────────────────────────────────────────

type Token = { kind: "word"; text: string; lower: string; at: number } | { kind: "punct"; text: ";" | "(" | ")"; at: number };
interface Range {
  name: string;
  start: number;
  end: number;
}

const STATEMENT_KINDS: Record<string, EvidenceStatementKind> = { select: "select", insert: "insert", update: "update", delete: "delete", merge: "merge", call: "call", perform: "other" };
/** `FOR UPDATE`, `ON DELETE CASCADE`, `BEFORE INSERT OR UPDATE`, `INSTEAD OF DELETE` are clauses, not statements. */
const CLAUSE_PRECEDERS = new Set(["for", "on", "of", "before", "after", "or", "instead"]);
const DYNAMIC_SKIP_PREV = new Set(["grant", "revoke", "deallocate", "drop"]);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function cutToBytes(text: string, maxBytes: number): string {
  return decoder.decode(encoder.encode(text).subarray(0, maxBytes)).replace(/�+$/, "");
}

/** Dollar-quoted function bodies hide their code from the scanner; blank the delimiters (same length) so it is scanned as code. */
function unwrapDollarBody(text: string): string {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? n : nl;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (ch === "'") {
      i += 1;
      while (i < n) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") i += 2;
          else break;
        } else i += 1;
      }
      i += 1;
    } else if (ch === "$") {
      const open = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80));
      if (!open) {
        i += 1;
        continue;
      }
      const tag = open[0];
      const close = text.indexOf(tag, i + tag.length);
      if (close < 0) return text;
      return `${text.slice(0, i)}${" ".repeat(tag.length)}${text.slice(i + tag.length, close)}${" ".repeat(tag.length)}${text.slice(close + tag.length)}`;
    } else {
      i += 1;
    }
  }
  return text;
}

/** Splits a package body into routines. `null` = no routine found; `"failed"` = the structure could not be followed. */
function splitRoutines(text: string, tokens: readonly Token[]): Range[] | null | "failed" {
  interface Open extends Range {
    begun: boolean;
    base: number;
  }
  const stack: Open[] = [];
  const out: Range[] = [];
  let depth = 0;
  let paren = 0;
  const nextSemicolonEnd = (from: number): number => {
    for (let j = from; j < tokens.length; j += 1) {
      const t = tokens[j]!;
      if (t.kind === "punct" && t.text === ";") return t.at + 1;
    }
    return text.length;
  };
  const hasBody = (from: number): boolean => {
    let p = 0;
    for (let j = from + 1; j < tokens.length && j < from + 5000; j += 1) {
      const t = tokens[j]!;
      if (t.kind === "punct") {
        if (t.text === "(") p += 1;
        else if (t.text === ")") p -= 1;
        else if (p <= 0) return false;
      } else if (p <= 0 && (t.lower === "is" || t.lower === "as")) {
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.text === "(") paren += 1;
      else if (t.text === ")") paren = Math.max(0, paren - 1);
      continue;
    }
    const prev = (() => {
      for (let j = i - 1; j >= 0; j -= 1) {
        const p = tokens[j]!;
        if (p.kind === "word") return p.lower;
        if (p.text === ";") return "";
      }
      return "";
    })();
    const top = stack[stack.length - 1];
    switch (t.lower) {
      case "procedure":
      case "function": {
        if (paren > 0 || prev === "end" || !hasBody(i)) break;
        if (top?.begun && depth > top.base) return "failed"; // a routine declared inside an executable section
        const name = /^\s*("(?:[^"]|"")+"|[A-Za-z_][\w$#]*)/.exec(text.slice(t.at + t.text.length, t.at + t.text.length + 260))?.[1] ?? t.text;
        stack.push({ name, start: t.at, end: t.at, begun: false, base: 0 });
        break;
      }
      case "begin":
        if (top && !top.begun) {
          top.begun = true;
          top.base = depth;
        }
        depth += 1;
        break;
      case "if":
      case "case":
      case "loop":
        if (prev !== "end") depth += 1;
        break;
      case "end":
        depth -= 1;
        if (top?.begun && depth === top.base) {
          stack.pop();
          if (stack.length === 0) {
            out.push({ name: top.name, start: top.start, end: nextSemicolonEnd(i) });
          }
        } else if (!top) {
          depth = Math.max(0, depth);
        }
        break;
      default:
        break;
    }
  }
  if (stack.length > 0) return "failed";
  return out.length === 0 ? null : out;
}

interface UnitDraft {
  name: string;
  start: number;
  end: number;
  refs: Map<string, Set<number>>;
  statements: EvidenceStatementDto[];
  comments: { line: number; text: string }[];
  dynamicLines: Set<number>;
  truncated: boolean;
}

const foldWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim();
const cutChars = (value: string, max: number): string => (value.length <= max ? value : Array.from(value).slice(0, max).join(""));

function commentBody(raw: string, dialect: ReferenceDialect): string {
  if (raw.startsWith("/*")) {
    const inner = raw.slice(2, raw.endsWith("*/") ? -2 : undefined);
    return inner
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*\*+\s?/, ""))
      .join(" ");
  }
  if (raw.startsWith("--")) return raw.replace(/^--+/, "");
  return dialect === "mariadb" ? raw.replace(/^#+/, "") : raw;
}

export function extractSourceEvidence(input: ExtractSourceEvidenceInput): SourceEvidenceDto {
  const { object, dialect } = input;
  const limits: EvidenceLimits = { ...DEFAULT_EVIDENCE_LIMITS, ...input.limits };
  const catalog = dedupe(input.catalogReferences, object.id);
  if (input.source === undefined) {
    return evidenceWithoutSource({ objectId: object.id, status: "no_source", catalogReferences: catalog });
  }

  let text = input.source;
  let sourceTruncated = false;
  if (byteLength(text) > limits.maxSourceBytes) {
    text = cutToBytes(text, limits.maxSourceBytes);
    sourceTruncated = true;
  }
  let partial = false;

  const scanText = dialect === "postgres" && (object.kind === "function" || object.kind === "procedure") ? unwrapDollarBody(text) : text;

  // One pass of the shared scanner collects everything positional.
  const tokens: Token[] = [];
  const refHits: { id: string; at: number }[] = [];
  const commentSpans: { start: number; end: number }[] = [];
  input.scanner(scanText, object.schemaName, object.id, {
    onReference: (id, at) => void refHits.push({ id, at }),
    onWord: (word, at) => void tokens.push({ kind: "word", text: word, lower: word.toLowerCase(), at }),
    onComment: (start, end) => void commentSpans.push({ start, end }),
    onPunctuation: (text, at) => void tokens.push({ kind: "punct", text, at }),
  });

  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const lastLine = text.endsWith("\n") && text.length > 0 ? lineStarts.length - 1 : lineStarts.length;

  // Units.
  let ranges: Range[] = [];
  if (object.kind === "package") {
    const split = splitRoutines(scanText, tokens);
    if (split === "failed") partial = true;
    else if (split !== null) ranges = split;
  }
  const whole: Range = { name: object.name, start: 0, end: text.length };
  const drafts: UnitDraft[] = [];
  const mk = (range: Range): UnitDraft => ({ name: range.name, start: range.start, end: range.end, refs: new Map(), statements: [], comments: [], dynamicLines: new Set(), truncated: false });
  const head = mk(whole);
  const routineDrafts = ranges.map(mk);
  const unitAt = (offset: number): UnitDraft => {
    let lo = 0;
    let hi = routineDrafts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const unit = routineDrafts[mid]!;
      if (offset < unit.start) hi = mid - 1;
      else if (offset >= unit.end) lo = mid + 1;
      else return unit;
    }
    return head;
  };

  // References.
  const catalogSet = new Set(catalog);
  const objectRefs = new Map<string, Set<number>>();
  for (const hit of refHits) {
    const line = lineOf(hit.at);
    (objectRefs.get(hit.id) ?? objectRefs.set(hit.id, new Set()).get(hit.id)!).add(line);
    const unit = unitAt(hit.at);
    (unit.refs.get(hit.id) ?? unit.refs.set(hit.id, new Set()).get(hit.id)!).add(line);
  }
  const refDto = (id: string, lines: Set<number> | undefined): EvidenceReferenceDto => ({
    objectId: id,
    origin: catalogSet.has(id) ? "catalog" : "parsed",
    estimated: !catalogSet.has(id),
    lines: [...(lines ?? [])].sort((a, b) => a - b).slice(0, MAX_LINES_PER_REFERENCE),
  });
  const references: EvidenceReferenceDto[] = [...catalog.map((id) => refDto(id, objectRefs.get(id))), ...[...objectRefs.keys()].filter((id) => !catalogSet.has(id)).map((id) => refDto(id, objectRefs.get(id)))];

  // Dynamic SQL lines and statements.
  const words = tokens.filter((t): t is Extract<Token, { kind: "word" }> => t.kind === "word");
  const semicolons = tokens.filter((t) => t.kind === "punct" && t.text === ";").map((t) => t.at);
  const nextSemicolon = (from: number): number => {
    let lo = 0;
    let hi = semicolons.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (semicolons[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    return lo < semicolons.length ? semicolons[lo]! : text.length;
  };
  const sortedHits = [...refHits].sort((a, b) => a.at - b.at);
  const idsBetween = (start: number, end: number): string[] => {
    let lo = 0;
    let hi = sortedHits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedHits[mid]!.at < start) lo = mid + 1;
      else hi = mid;
    }
    const ids: string[] = [];
    for (let k = lo; k < sortedHits.length && sortedHits[k]!.at < end; k += 1) if (!ids.includes(sortedHits[k]!.id)) ids.push(sortedHits[k]!.id);
    return ids;
  };

  let redactions = 0;
  let openUntil = -1;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const prev = words[i - 1]?.lower ?? "";
    const next = words[i + 1]?.lower ?? "";
    const unit = unitAt(w.at);
    if ((w.lower === "execute" && next !== "function" && next !== "procedure" && !DYNAMIC_SKIP_PREV.has(prev)) || (w.lower === "prepare" && !DYNAMIC_SKIP_PREV.has(prev))) {
      if (unit.dynamicLines.size < MAX_DYNAMIC_LINES_PER_UNIT) unit.dynamicLines.add(lineOf(w.at));
      else unit.truncated = true;
    }
    if (w.at < openUntil) continue;
    const kind = STATEMENT_KINDS[w.lower];
    if (kind === undefined) continue;
    if ((w.lower === "update" || w.lower === "delete" || w.lower === "insert") && CLAUSE_PRECEDERS.has(prev)) continue;
    const end = nextSemicolon(w.at);
    openUntil = end;
    if (unit.statements.length >= limits.maxStatementsPerUnit) {
      unit.truncated = true;
      continue;
    }
    const redacted = redactSourceText(text.slice(w.at, Math.min(end, w.at + limits.snippetChars * 4)), dialect);
    redactions += redacted.redactions;
    unit.statements.push({ kind, line: lineOf(w.at), snippet: cutChars(foldWhitespace(redacted.text), limits.snippetChars), objectIds: idsBetween(w.at, end) });
  }

  // Comments.
  for (const span of commentSpans) {
    const unit = unitAt(span.start);
    const raw = text.slice(span.start, Math.min(span.end, span.start + limits.commentChars * 4));
    const body = foldWhitespace(commentBody(raw, dialect));
    if (body === "") continue;
    if (unit.comments.length >= limits.maxCommentsPerUnit) {
      unit.truncated = true;
      continue;
    }
    const redacted = redactSourceText(body, dialect, { comment: true });
    redactions += redacted.redactions;
    unit.comments.push({ line: lineOf(span.start), text: cutChars(redacted.text, limits.commentChars) });
  }

  // Assemble the units. The object-level unit exists when it is the only one or holds anything of its own.
  const headHasContent = head.refs.size > 0 || head.statements.length > 0 || head.comments.length > 0 || head.dynamicLines.size > 0;
  const all = routineDrafts.length === 0 ? [head] : headHasContent ? [head, ...routineDrafts] : routineDrafts;
  const toDto = (draft: UnitDraft): EvidenceUnitDto => ({
    name: draft.name,
    startLine: lineOf(draft.start),
    endLine: draft === head ? lastLine : lineOf(Math.max(draft.start, draft.end - 1)),
    references: [...draft.refs.entries()].map(([id, lines]) => refDto(id, lines)),
    statements: draft.statements,
    comments: draft.comments,
    dynamicSqlLines: [...draft.dynamicLines].sort((a, b) => a - b),
    truncated: draft.truncated,
  });
  let units = all.map(toDto);
  if (units.length > limits.maxUnits) {
    units = units.slice(0, limits.maxUnits);
    partial = true;
  }

  const build = (): SourceEvidenceDto => ({
    objectId: object.id,
    extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
    status: sourceTruncated ? "truncated" : partial ? "partial" : "complete",
    references: refsOut,
    units,
    redactions,
  });
  let refsOut = references;
  let evidence = build();
  while (byteLength(JSON.stringify(evidence)) > limits.maxEvidenceBytes && units.length > 0) {
    units = units.slice(0, -1);
    partial = true;
    evidence = build();
  }
  while (byteLength(JSON.stringify(evidence)) > limits.maxEvidenceBytes && refsOut.length > 0) {
    refsOut = refsOut.slice(0, Math.floor(refsOut.length / 2));
    partial = true;
    evidence = build();
  }
  return evidence;
}
