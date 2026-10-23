import type { SchemaObjectKind } from "./types";

export type ReferenceDialect = "postgres" | "oracle" | "mariadb";

/** A collected object a definition text may refer to. Triggers are accepted but never resolved (nothing references a trigger by name). */
export interface ReferenceCandidate {
  id: string;
  schemaName: string;
  name: string;
  kind: SchemaObjectKind;
}

/** `(text, defaultSchemaName, selfId) => object ids`, deduped, in order of first mention. */
export type ReferenceResolver = (text: string, defaultSchemaName: string, selfId?: string) => string[];

/**
 * Optional observers of one scan (GPTWEB-32). Offsets are UTF-16 indexes into the scanned text. The scanner is the
 * only lexer: callers that need positions, comments or keywords use these hooks instead of re-implementing it.
 */
export interface ReferenceScanHooks {
  /** One resolved mention; an overloaded routine reports each overload at the same offset. Every mention is reported (the resolver dedupes). */
  onReference?(objectId: string, offset: number): void;
  /** An unquoted identifier or keyword that starts a (possibly dotted) name, in its original spelling. */
  onWord?(word: string, offset: number): void;
  /** A comment, `[start, end)` including its markers. */
  onComment?(start: number, end: number): void;
  /** `;`, `(` or `)` outside comments and strings. */
  onPunctuation?(char: ";" | "(" | ")", offset: number): void;
}

/** `createReferenceResolver` with hooks: reports positions instead of returning ids. */
export type ReferenceScanner = (text: string, defaultSchemaName: string, selfId: string | undefined, hooks: ReferenceScanHooks) => void;

const SEP = "\u0000";

const isIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code > 127;
const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/**
 * Builds the name index once per collection; the returned function scans a definition in a single pass.
 * Rules (docs/decisions/gptweb-25-dependencies.md section 2): comments and string literals are skipped; unquoted
 * identifiers fold per dialect (PostgreSQL lower, Oracle upper, MariaDB compared case-insensitively), quoted ones are
 * exact; `schema.name` matches exactly, a bare `name` prefers the default schema and otherwise must be unique across
 * schemas (several overloads of one routine in one schema all count). `alias.column` falls back to resolving `alias`.
 */
export function createReferenceResolver(candidates: readonly ReferenceCandidate[], dialect: ReferenceDialect): ReferenceResolver {
  const scan = createReferenceScanner(candidates, dialect);
  return (text, defaultSchemaName, selfId) => {
    const found = new Set<string>();
    scan(text, defaultSchemaName, selfId, { onReference: (id) => void found.add(id) });
    return [...found];
  };
}

/** The position-reporting form of `createReferenceResolver` (same rules, same single pass). */
export function createReferenceScanner(candidates: readonly ReferenceCandidate[], dialect: ReferenceDialect): ReferenceScanner {
  const fold = (value: string): string => (dialect === "mariadb" ? value.toLowerCase() : value);
  const byQualified = new Map<string, ReferenceCandidate[]>();
  const byName = new Map<string, ReferenceCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.kind === "trigger") continue;
    const name = fold(candidate.name);
    const qualified = `${fold(candidate.schemaName)}${SEP}${name}`;
    (byQualified.get(qualified) ?? byQualified.set(qualified, []).get(qualified)!).push(candidate);
    (byName.get(name) ?? byName.set(name, []).get(name)!).push(candidate);
  }

  const isRoutine = (candidate: ReferenceCandidate) => candidate.kind === "function" || candidate.kind === "procedure";
  /** One object, or all overloads of one routine name in one schema; anything else is ambiguous. */
  const pick = (matches: readonly ReferenceCandidate[] | undefined): readonly ReferenceCandidate[] => {
    if (!matches || matches.length === 0) return [];
    if (matches.length === 1) return matches;
    const schema = matches[0]!.schemaName;
    return matches.every((match) => isRoutine(match) && match.schemaName === schema) ? matches : [];
  };

  /** MariaDB compares case-insensitively; when that matches several objects, the exact-case spelling decides. */
  const exact = (matches: readonly ReferenceCandidate[] | undefined, raw: readonly string[], qualified: boolean): readonly ReferenceCandidate[] => {
    const all = pick(matches);
    if (all.length > 0 || !matches || dialect !== "mariadb") return all;
    return pick(matches.filter((m) => (qualified ? m.schemaName === raw[0] && m.name === raw[1] : m.name === raw[0])));
  };

  const resolveChain = (raw: readonly string[], defaultSchemaKey: string): readonly ReferenceCandidate[] => {
    const parts = raw.map((p, idx) => (idx < 2 ? fold(p) : p));
    if (parts.length >= 2) {
      const qualified = exact(byQualified.get(`${parts[0]}${SEP}${parts[1]}`), raw, true);
      if (qualified.length > 0) return qualified;
    }
    const all = byName.get(parts[0]!);
    if (!all) return [];
    const sameSchema = all.filter((candidate) => fold(candidate.schemaName) === defaultSchemaKey);
    return sameSchema.length > 0 ? exact(sameSchema, raw, false) : exact(all, raw, false);
  };

  const unquotedFold = dialect === "postgres" ? (v: string) => v.toLowerCase() : dialect === "oracle" ? (v: string) => v.toUpperCase() : (v: string) => v; // MariaDB: keep the spelling; `fold` compares case-insensitively
  const doubleQuoteIsIdentifier = dialect !== "mariadb";
  const hashIsComment = dialect === "mariadb";
  const backslashEscapes = dialect === "mariadb";
  const dollarQuotes = dialect === "postgres";
  const nestedBlockComments = dialect === "postgres";

  return (text, defaultSchemaName, selfId, hooks) => {
    const defaultSchemaKey = fold(defaultSchemaName);
    const n = text.length;
    let i = 0;

    /** Reads one identifier at `i` (quoted or not); advances `i`. Returns the folded value, or undefined when none starts here. */
    const readIdentifier = (): string | undefined => {
      const ch = text[i]!;
      const code = text.charCodeAt(i);
      if ((ch === '"' && doubleQuoteIsIdentifier) || (ch === "`" && dialect === "mariadb")) {
        let value = "";
        i++;
        while (i < n) {
          if (text[i] === ch) {
            if (text[i + 1] === ch) { value += ch; i += 2; continue; }
            i++;
            break;
          }
          value += text[i++];
        }
        return value;
      }
      if (!isIdentStart(code)) return undefined;
      const start = i;
      i++;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (isIdentStart(c) || isDigit(c) || c === 36 /* $ */ || (c === 35 /* # */ && dialect === "oracle")) i++;
        else break;
      }
      return unquotedFold(text.slice(start, i));
    };

    /** End index of the comment starting at `p`, or -1 when none starts there. */
    const commentEnd = (p: number): number => {
      const c0 = text[p];
      if (c0 === "-" && text[p + 1] === "-") {
        if (dialect === "mariadb") {
          // MariaDB: `--` opens a comment only before whitespace / a control character / the end of the text.
          const after = p + 2 < n ? text.charCodeAt(p + 2) : 32;
          if (after > 32) return -1;
        }
        const nl = text.indexOf("\n", p);
        return nl < 0 ? n : nl;
      }
      if (c0 === "/" && text[p + 1] === "*") {
        if (!nestedBlockComments) {
          const end = text.indexOf("*/", p + 2);
          return end < 0 ? n : end + 2;
        }
        let depth = 1;
        let q = p + 2;
        while (q < n && depth > 0) {
          if (text[q] === "/" && text[q + 1] === "*") { depth++; q += 2; }
          else if (text[q] === "*" && text[q + 1] === "/") { depth--; q += 2; }
          else q++;
        }
        return q;
      }
      if (c0 === "#" && hashIsComment) {
        const nl = text.indexOf("\n", p);
        return nl < 0 ? n : nl;
      }
      return -1;
    };
    /** Skips whitespace and comments from `p`. */
    const skipTrivia = (p: number): number => {
      while (p < n) {
        if (text.charCodeAt(p) <= 32) { p++; continue; }
        const end = commentEnd(p);
        if (end < 0) break;
        p = end;
      }
      return p;
    };
    const identifierStartsAt = (p: number): boolean => {
      const c0 = text[p];
      return (c0 === '"' && doubleQuoteIsIdentifier) || (c0 === "`" && dialect === "mariadb") || (p < n && isIdentStart(text.charCodeAt(p)));
    };
    const skipString = (quote: string, escapes: boolean): void => {
      i++;
      while (i < n) {
        if (escapes && text[i] === "\\") { i += 2; continue; }
        if (text[i] === quote) {
          if (text[i + 1] === quote) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
    };

    while (i < n) {
      const before = i;
      const ch = text[i]!;
      const code = text.charCodeAt(i);
      const commentTo = commentEnd(i);
      if (commentTo >= 0) {
        hooks.onComment?.(i, commentTo);
        i = commentTo;
      } else if (ch === "'" || (ch === '"' && !doubleQuoteIsIdentifier)) {
        skipString(ch, backslashEscapes);
      } else if (dialect === "postgres" && (ch === "E" || ch === "e") && text[i + 1] === "'") {
        i++;
        skipString("'", true); // E'...' escape string
      } else if (ch === "$" && dollarQuotes) {
        const tag = /^\$[A-Za-z_\u0080-\uFFFF]?[A-Za-z0-9_\u0080-\uFFFF]*\$/.exec(text.slice(i, i + 64));
        if (tag) {
          const end = text.indexOf(tag[0], i + tag[0].length);
          i = end < 0 ? n : end + tag[0].length;
        } else {
          i++; // positional parameter $1
        }
      } else if (isDigit(code)) {
        i++;
        while (i < n && (isIdentStart(text.charCodeAt(i)) || isDigit(text.charCodeAt(i)) || text[i] === ".")) i++;
      } else if (identifierStartsAt(i)) {
        const parts: string[] = [];
        const chainStart = i;
        const quotedStart = ch === '"' || ch === "`";
        let part = readIdentifier();
        if (!quotedStart && hooks.onWord) {
          hooks.onWord(text.slice(chainStart, i), chainStart);
        }
        while (part !== undefined) {
          parts.push(part);
          const dot = skipTrivia(i);
          const next = text[dot] === "." ? skipTrivia(dot + 1) : -1;
          if (parts.length < 3 && next >= 0 && next < n && identifierStartsAt(next)) {
            i = next;
            part = readIdentifier();
          } else {
            break;
          }
        }
        if (parts.length > 0) {
          for (const match of resolveChain(parts, defaultSchemaKey)) {
            if (match.id !== selfId) hooks.onReference?.(match.id, chainStart);
          }
        }
      } else {
        if ((ch === ";" || ch === "(" || ch === ")") && hooks.onPunctuation) {
          hooks.onPunctuation(ch, i);
        }
        i++;
      }
      if (i <= before) i = before + 1; // defensive: the scan must always make progress
    }
  };
}

export interface ExtractReferencesOptions {
  candidates: readonly ReferenceCandidate[];
  dialect: ReferenceDialect;
  defaultSchemaName: string;
  selfId?: string;
}

/** One-shot form of `createReferenceResolver`; build the resolver once when resolving many texts. */
export function extractReferencedObjects(text: string, options: ExtractReferencesOptions): string[] {
  return createReferenceResolver(options.candidates, options.dialect)(text, options.defaultSchemaName, options.selfId);
}
