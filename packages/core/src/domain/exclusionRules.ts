import { InvalidArgumentError } from "../errors";
import type { DatabaseMetadata, SchemaObjectMetadata } from "./types";

/**
 * Index exclusion rules, ported from the VS Code extension (`metadataExclusionFilter`): exact object ids plus regular
 * expressions tested (unanchored, no flags) against `schema.name`. Stored per connection in
 * `connections.options.indexExclusions`.
 */
export interface IndexExclusionRules {
  tableIds: string[];
  patterns: string[];
}

export const MAX_EXCLUSION_PATTERNS = 200;
export const MAX_EXCLUSION_TABLE_IDS = 5000;
export const MAX_EXCLUSION_PATTERN_LENGTH = 200;
export const MAX_EXCLUSION_ID_LENGTH = 1024;
/** Qualified names longer than this are never tested against patterns, so a pattern never runs on unbounded input. */
export const EXCLUSION_MATCH_INPUT_LIMIT = 256;
/** Patterns may contain at most this many repeating quantifiers (`*`, `+`, `{n,}`, `{n,m>1}`): bounds polynomial blow-up. */
export const MAX_REPEATING_QUANTIFIERS = 3;

export function emptyExclusionRules(): IndexExclusionRules {
  return { tableIds: [], patterns: [] };
}

function stringList(value: unknown, field: string, max: number, maxLength: number): string[] {
  if (!Array.isArray(value)) {
    throw new InvalidArgumentError(`${field} must be an array of strings`);
  }
  if (value.length > max * 2) {
    throw new InvalidArgumentError(`${field} has too many entries (max ${max})`);
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new InvalidArgumentError(`${field} must be an array of strings`);
    }
    const trimmed = entry.trim();
    if (trimmed === "") {
      continue;
    }
    if (trimmed.length > maxLength) {
      throw new InvalidArgumentError(`${field} entries must be at most ${maxLength} characters`);
    }
    if (!result.includes(trimmed)) {
      result.push(trimmed);
    }
  }
  if (result.length > max) {
    throw new InvalidArgumentError(`${field} has too many entries (max ${max})`);
  }
  return result;
}

/** Validates, trims and de-duplicates rules. Throws InvalidArgumentError (the message may quote the offending pattern). */
export function normalizeExclusionRules(input: unknown): IndexExclusionRules {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidArgumentError("Exclusion rules must be an object with tableIds and patterns");
  }
  const candidate = input as { tableIds?: unknown; patterns?: unknown };
  const tableIds = stringList(candidate.tableIds, "tableIds", MAX_EXCLUSION_TABLE_IDS, MAX_EXCLUSION_ID_LENGTH);
  const patterns = stringList(candidate.patterns, "patterns", MAX_EXCLUSION_PATTERNS, MAX_EXCLUSION_PATTERN_LENGTH);
  for (const pattern of patterns) {
    assertSafePattern(pattern);
  }
  return { tableIds, patterns };
}

/** Rules stored in a connection's options; absent means none. Stored rules that no longer validate are an error. */
export function readExclusionRules(options: Record<string, unknown> | undefined): IndexExclusionRules {
  const stored = options?.indexExclusions;
  return stored === undefined ? emptyExclusionRules() : normalizeExclusionRules(stored);
}

/**
 * Guard against catastrophic backtracking (ReDoS). JavaScript has no regex timeout, so unsafe shapes are refused up
 * front instead of being run. Strict by design: a pattern may not
 *  - apply ANY quantifier (`*` `+` `?` `{n}` `{n,}` `{n,m}`) to a group (`(a|aa){40}`, `(a+)+`, `(foo)?`),
 *  - use backreferences, lookahead/lookbehind or named groups (only plain `(...)` and `(?:...)`),
 *  - repeat more than MAX_REPEATING_QUANTIFIERS atoms (`*`, `+`, `{n,}`, `{n,m>1}`) in total,
 * so every accepted pattern is a sequence of atoms with at most three repeats: polynomial of low degree on input
 * that is itself capped (see EXCLUSION_MATCH_INPUT_LIMIT). `(foo|bar)` stays valid, `(foo|bar)+` is refused.
 */
function assertSafePattern(pattern: string): void {
  try {
    new RegExp(pattern);
  } catch {
    throw new InvalidArgumentError(`Invalid table exclusion regular expression: ${pattern}`);
  }
  const unsafe = (reason: string): never => {
    throw new InvalidArgumentError(`Unsafe table exclusion regular expression (${reason}): ${pattern}`);
  };

  // Length of a quantifier at `i` (0 = none) and whether it can repeat more than once.
  const quantifierAt = (i: number): { length: number; repeats: boolean } | undefined => {
    const char = pattern[i];
    let length: number;
    let repeats = false;
    if (char === "*" || char === "+") {
      length = 1;
      repeats = true;
    } else if (char === "?") {
      length = 1;
    } else if (char === "{") {
      const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(i));
      if (!match) {
        return undefined;
      }
      length = match[0].length;
      const max = match[2] === undefined ? Number(match[1]) : match[3] === "" ? Infinity : Number(match[3]);
      repeats = max > 1;
    } else {
      return undefined;
    }
    if (pattern[i + length] === "?") {
      length += 1; // lazy
    }
    return { length, repeats };
  };

  let repeating = 0;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "\\") {
      const next = pattern[i + 1] ?? "";
      if (/[1-9]/.test(next) || next === "k") {
        unsafe("backreference");
      }
      i += 2;
    } else if (char === "[") {
      i += 1;
      while (i < pattern.length && pattern[i] !== "]") {
        i += pattern[i] === "\\" ? 2 : 1;
      }
      i += 1;
    } else if (char === "(") {
      i += 1;
      if (pattern[i] === "?") {
        if (pattern[i + 1] !== ":") {
          unsafe("lookaround and named groups are not allowed");
        }
        i += 2;
      }
    } else if (char === ")") {
      i += 1;
      if (quantifierAt(i)) {
        unsafe("quantified group");
      }
    } else {
      const quantifier = quantifierAt(i);
      if (quantifier) {
        i += quantifier.length;
        if (quantifier.repeats) {
          repeating += 1;
        }
      } else {
        i += 1;
      }
    }
  }
  if (repeating > MAX_REPEATING_QUANTIFIERS) {
    unsafe(`more than ${MAX_REPEATING_QUANTIFIERS} repeating quantifiers`);
  }
}

export interface ExclusionFilterResult {
  metadata: DatabaseMetadata;
  /** Schema objects removed (tables, views, routines, sequences, and triggers on removed tables). */
  excludedObjectCount: number;
  /** Objects whose qualified name is longer than EXCLUSION_MATCH_INPUT_LIMIT: patterns are NOT tried on them (exact ids still apply). */
  unmatchedLongNames: number;
}

/**
 * Removes excluded objects and everything hanging off them (columns, keys, indexes, foreign keys at either end,
 * triggers on a removed table). Returns the input itself when nothing matches. Schemas are kept.
 */
export function filterMetadataByExclusionRules(metadata: DatabaseMetadata, rules: IndexExclusionRules): ExclusionFilterResult {
  const exactIds = new Set(rules.tableIds);
  const patterns = rules.patterns.map((pattern) => new RegExp(pattern));
  if (exactIds.size === 0 && patterns.length === 0) {
    return { metadata, excludedObjectCount: 0, unmatchedLongNames: 0 };
  }
  const schemaNames = new Map(metadata.schemas.map((schema) => [schema.id, schema.name]));
  const excluded = new Set<string>();
  let unmatchedLongNames = 0;
  for (const object of metadata.objects) {
    if (exactIds.has(object.id)) {
      excluded.add(object.id);
      continue;
    }
    const schemaName = schemaNames.get(object.schemaId);
    const raw = schemaName === undefined ? object.name : `${schemaName}.${object.name}`;
    if (raw.length > EXCLUSION_MATCH_INPUT_LIMIT) {
      unmatchedLongNames += 1;
      continue;
    }
    if (patterns.some((pattern) => pattern.test(raw))) {
      excluded.add(object.id);
    }
  }
  for (const object of metadata.objects) {
    if (object.kind === "trigger" && object.tableId !== undefined && excluded.has(object.tableId)) {
      excluded.add(object.id);
    }
  }
  if (excluded.size === 0) {
    return { metadata, excludedObjectCount: 0, unmatchedLongNames };
  }
  const excludedColumns = new Set(metadata.columns.filter((column) => excluded.has(column.tableId)).map((column) => column.id));
  return {
    excludedObjectCount: excluded.size,
    unmatchedLongNames,
    metadata: {
      ...metadata,
      objects: metadata.objects.filter((object) => !excluded.has(object.id)),
      columns: metadata.columns.filter((column) => !excluded.has(column.tableId)),
      primaryKeys: metadata.primaryKeys.filter((key) => !excluded.has(key.tableId)),
      foreignKeys: metadata.foreignKeys.filter((key) => !excluded.has(key.sourceTableId) && !excluded.has(key.targetTableId)),
      indexes: metadata.indexes.filter((index) => !excluded.has(index.tableId) && index.columnIds.every((columnId) => !excludedColumns.has(columnId))),
      ...(metadata.dependencies === undefined
        ? {}
        : { dependencies: metadata.dependencies.filter((edge) => !excluded.has(edge.sourceObjectId) && !excluded.has(edge.targetObjectId)) }),
    },
  };
}

