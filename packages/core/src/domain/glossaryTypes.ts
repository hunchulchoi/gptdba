import { InvalidArgumentError } from "../errors";

/**
 * Data type normalization for the naming checks (GPTWEB-28 §3). Database types are reduced to a small set of
 * families so `varchar2`, `character varying` and `nvarchar` compare equal; length and scale are read from the
 * collected type text when it has them (MariaDB and Oracle do, PostgreSQL does not).
 */
export interface ParsedType {
  family: string;
  length?: number;
  scale?: number;
}

const GROUP = /\(([^)]*)\)/;
const NUMBERS = /^\s*(\d+)\s*(?:,\s*(-?\d+)\s*)?(?:\s+(?:byte|char))?\s*$/i;

const SIZED = new Set(["varchar", "char", "integer", "numeric"]);

const FAMILIES: [match: (base: string) => boolean, family: string][] = [
  [(b) => /^(national )?(character|char) varying$|^varying character$|^n?varchar2?$|^varchar$|^string$/.test(b), "varchar"],
  [(b) => /^(national )?(character|char)$|^n?char$|^bpchar$/.test(b), "char"],
  [(b) => /^(tiny|medium|long)?text$|^n?clob$|^long$/.test(b), "text"],
  [(b) => /^(tiny|small|medium|big)?int$|^int[1248]$|^integer$|^(small|big)?serial$/.test(b), "integer"],
  [(b) => /^(number|numeric|decimal|dec|fixed)$/.test(b), "numeric"],
  [(b) => /^(float[48]?|double( precision)?|real|binary_float|binary_double)$/.test(b), "float"],
  [(b) => b === "date", "date"],
  [(b) => /^(timestamp|datetime)/.test(b) || b === "timestamptz", "timestamp"],
  [(b) => /^time( with(out)? (local )?time zone)?$|^timetz$/.test(b), "time"],
  [(b) => /^bool(ean)?$/.test(b), "boolean"],
  [(b) => /^(bytea|(tiny|medium|long)?blob|raw|long raw|binary|varbinary)$/.test(b), "binary"],
  [(b) => /^jsonb?$/.test(b), "json"],
  [(b) => b === "uuid", "uuid"],
];

/** `VARCHAR2(20 BYTE)` -> varchar/20, `NUMBER(10)` -> numeric/10/0, `int(11) unsigned` -> integer/11, `NUMBER` -> numeric. */
export function parseDataType(raw: string): ParsedType {
  const text = raw.trim().toLowerCase();
  const group = GROUP.exec(text);
  const base = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(unsigned|signed|zerofill)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const family = FAMILIES.find(([matches]) => matches(base))?.[1] ?? (base.split(" ")[0] || "other");
  const numbers = group && SIZED.has(family) ? NUMBERS.exec(group[1]) : null; // timestamp(6), float(53)... precision is noise
  const length = numbers ? Number(numbers[1]) : undefined;
  let scale = numbers?.[2] === undefined ? undefined : Number(numbers[2]);
  if (family === "numeric" && length !== undefined && scale === undefined) {
    scale = 0; // NUMBER(10) / DECIMAL(10): no fractional digits
  }
  return { family, ...(length === undefined ? {} : { length }), ...(scale === undefined ? {} : { scale }) };
}

/** `varchar(20)`, `numeric(15,2)`, `date`. */
export function describeType(type: ParsedType): string {
  if (type.length === undefined) {
    return type.family;
  }
  return type.scale !== undefined && type.family === "numeric" ? `${type.family}(${type.length},${type.scale})` : `${type.family}(${type.length})`;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Validated family, length and scale of a domain as the glossary stores them. */
export function normalizeDomainType(input: { dataType: string; length?: number | null; scale?: number | null }): { dataType: string; length?: number; scale?: number } {
  const text = typeof input.dataType === "string" ? input.dataType.trim() : "";
  if (text === "" || text.length > 100) {
    throw new InvalidArgumentError("dataType must be 1 to 100 characters");
  }
  const parsed = parseDataType(text);
  const length = input.length ?? parsed.length;
  const scale = input.scale ?? parsed.scale;
  if (length !== undefined && !isCount(length)) {
    throw new InvalidArgumentError("length must be a non-negative integer");
  }
  if (scale !== undefined && !isCount(scale)) {
    throw new InvalidArgumentError("scale must be a non-negative integer");
  }
  if (scale !== undefined && length !== undefined && scale > length) {
    throw new InvalidArgumentError("scale must not exceed length");
  }
  return { dataType: parsed.family, ...(length === undefined ? {} : { length }), ...(scale === undefined ? {} : { scale }) };
}

export interface TypeComparison {
  match: boolean;
  /** True only when the lengths took part in the decision; false when a side had none (PostgreSQL types carry no length). */
  lengthCompared: boolean;
}

/** Whether a collected column type satisfies a domain (family first, then length / precision / scale where both sides have them). */
export function compareDataType(column: ParsedType, domain: { dataType: string; length?: number; scale?: number }): TypeComparison {
  const domainFamily = domain.dataType;
  const bothLengths = column.length !== undefined && domain.length !== undefined;
  if (column.family !== domainFamily) {
    const integerLike = (type: { family: string; scale?: number }) => type.family === "integer" || (type.family === "numeric" && (type.scale ?? 0) === 0);
    const crossed = (column.family === "integer" && domainFamily === "numeric") || (column.family === "numeric" && domainFamily === "integer");
    const match = crossed && integerLike(column) && integerLike({ family: domainFamily, ...(domain.scale === undefined ? {} : { scale: domain.scale }) });
    return { match, lengthCompared: false };
  }
  switch (column.family) {
    case "varchar":
    case "char":
      return { match: !bothLengths || column.length === domain.length, lengthCompared: bothLengths };
    case "numeric": {
      const sameScale = column.scale === undefined || domain.scale === undefined || column.scale === domain.scale;
      const samePrecision = !bothLengths || column.length === domain.length;
      return { match: sameScale && samePrecision, lengthCompared: bothLengths };
    }
    default:
      return { match: true, lengthCompared: false }; // integer display width, timestamp precision and the like are noise
  }
}
