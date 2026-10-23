import type { SensitiveCandidateDto, SensitiveCategory } from "../api/contracts";

/**
 * GPTWEB-29 metadata-only sensitive column detection. Pure and fast: it looks at the column name, the collected
 * comment, the team description, the data type and the object name, and never at row data.
 */

/** Table order: it decides ties between equally confident categories. */
export const SENSITIVE_CATEGORIES = [
  "resident_id",
  "phone",
  "email",
  "bank_account",
  "card_number",
  "address",
  "birth_date",
  "passport",
  "driver_license",
  "person_name",
  "credential",
  "ip_address",
  "location",
  "other",
] as const satisfies readonly SensitiveCategory[];

export const SENSITIVE_CATEGORY_LABELS: Record<SensitiveCategory, string> = {
  resident_id: "주민등록번호",
  phone: "전화번호",
  email: "이메일",
  bank_account: "계좌번호",
  card_number: "카드번호",
  address: "주소",
  birth_date: "생년월일",
  passport: "여권번호",
  driver_license: "운전면허번호",
  person_name: "이름",
  credential: "인증정보",
  ip_address: "IP 주소",
  location: "위치정보",
  other: "기타",
};

export function isSensitiveCategory(value: unknown): value is SensitiveCategory {
  return typeof value === "string" && (SENSITIVE_CATEGORIES as readonly string[]).includes(value);
}

export interface SensitiveColumnInput {
  name: string;
  dataType?: string;
  /** Comment collected from the database. */
  comment?: string;
  /** Team description (overlay). */
  teamComment?: string;
}

export interface SensitiveObjectInput {
  name: string;
  comment?: string;
}

/** camelCase / snake_case / digits to lowercase tokens: `custPhoneNo` -> cust, phone, no; `addr1` -> addr, 1. */
export function tokenizeColumnName(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9가-힣]+/)
    .filter((token) => token !== "")
    .map((token) => token.toLowerCase());
}

type Tier = "high" | "medium";
interface Ctx {
  tokens: string[];
  /** Tokens without pure digits. */
  words: string[];
  objectWords: string[];
  dataType: string;
}
type NameRule = (ctx: Ctx) => string | undefined;
interface Hit {
  tier: Tier;
  reason: string;
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────
const set = (...words: string[]): ReadonlySet<string> => new Set(words);
const first = (ctx: Ctx, words: ReadonlySet<string>): string | undefined => ctx.tokens.find((token) => words.has(token));
/** Two adjacent tokens, the first from `a`, the second from `b`; the reason is `x_y`. */
const seq = (ctx: Ctx, a: ReadonlySet<string>, b: ReadonlySet<string>): string | undefined => {
  for (let i = 0; i + 1 < ctx.tokens.length; i += 1) {
    if (a.has(ctx.tokens[i]) && b.has(ctx.tokens[i + 1])) {
      return `${ctx.tokens[i]}_${ctx.tokens[i + 1]}`;
    }
  }
  return undefined;
};
const NUMBER_WORDS = set("no", "num", "number", "nbr");

/** People and positions that may stand next to a bare word (`user_mail`, `reg_ip`). */
const PERSON_CONTEXT = set(
  "cust", "customer", "client", "user", "usr", "emp", "employee", "patient", "pat", "member", "mbr", "person", "psn", "staff", "student", "guardian", "applicant", "holder", "contact", "owner",
);
const BARE_COMPANIONS = new Set<string>([...PERSON_CONTEXT, "main", "sub", "home", "work", "office", "reg", "new", "old", "last", "first", "primary", "secondary", "emerg", "emergency", "parent"]);

/** `word` with at most harmless companions: `mail`, `cust_mail`, `mail1` yes; `mail_box_id` no. */
const lone = (ctx: Ctx, words: ReadonlySet<string>, extraCompanions: ReadonlySet<string> = set()): string | undefined => {
  const found = ctx.words.find((word) => words.has(word));
  if (found === undefined) {
    return undefined;
  }
  return ctx.words.every((word) => word === found || BARE_COMPANIONS.has(word) || extraCompanions.has(word)) ? found : undefined;
};
const anyOf = (...rules: NameRule[]): NameRule => (ctx) => {
  for (const rule of rules) {
    const reason = rule(ctx);
    if (reason !== undefined) {
      return reason;
    }
  }
  return undefined;
};
const word = (...words: string[]): NameRule => {
  const wanted = set(...words);
  return (ctx) => first(ctx, wanted);
};
const pair = (a: Iterable<string>, b: Iterable<string>): NameRule => {
  const left = set(...a);
  const right = set(...b);
  return (ctx) => seq(ctx, left, right);
};

interface Spec {
  category: SensitiveCategory;
  high: NameRule;
  medium?: NameRule;
  /** Matches in the column name when it contains Hangul, and in comments. */
  commentHigh?: RegExp;
  commentMedium?: RegExp;
  /** The category does not apply to the column at all (e.g. `table_name` is not a person name). */
  veto?: (ctx: Ctx) => boolean;
  /** Data types the category tolerates (default: everything but dates/booleans, which are handled globally). */
  typeOk?: (dataType: string) => boolean;
}

const never: NameRule = () => undefined;

const NON_PERSON_CONTEXT = set(
  "table", "tbl", "column", "col", "code", "cd", "schema", "file", "path", "index", "idx", "object", "obj", "class", "category", "cate", "product", "prod", "item", "menu", "system", "sys", "host", "server", "service", "app", "role", "group", "grp", "dept", "department", "org", "company", "comp", "corp", "bank", "branch", "team", "project", "prj", "job", "batch", "proc", "func", "view", "db", "domain", "type", "tag", "label", "brand", "program", "pgm", "screen", "scr", "page", "url", "site", "shop", "store", "goods", "term",
);
const NAME_WORDS = set("name", "nm", "names");
const FULL_NAME_PARTS = set("first", "last", "full", "sur", "given", "family", "real", "middle");

const personNameMedium: NameRule = (ctx) => {
  const name = ctx.words.find((token) => NAME_WORDS.has(token));
  if (name === undefined) {
    return undefined;
  }
  const others = ctx.words.filter((token) => token !== name);
  const person = others.find((token) => PERSON_CONTEXT.has(token) || FULL_NAME_PARTS.has(token));
  if (person !== undefined) {
    return `${person}_${name}`;
  }
  // A bare `name` column of a person table (`employee.name`).
  if (others.length === 0 && ctx.objectWords.some((token) => PERSON_CONTEXT.has(token)) && !ctx.objectWords.some((token) => NON_PERSON_CONTEXT.has(token))) {
    return name;
  }
  return undefined;
};

const ADDR_WORDS = set("addr", "address");
const NOT_POSTAL_ADDRESS = set("mail", "email", "ip", "mac", "url", "web", "http", "host", "server", "wallet", "contract", "eth", "btc", "memory", "mem");
const addressHigh: NameRule = (ctx) => {
  for (let i = 0; i < ctx.tokens.length; i += 1) {
    if (ADDR_WORDS.has(ctx.tokens[i]) && !(i > 0 && NOT_POSTAL_ADDRESS.has(ctx.tokens[i - 1]))) {
      return ctx.tokens[i];
    }
  }
  return undefined;
};
const ZIP_WORDS = set("zip", "zipcode", "postcode", "postal", "postalcode");
const ZIP_COMPANIONS = set("code", "cd", "no", "num", "number");
const addressMedium: NameRule = anyOf(
  (ctx) => lone(ctx, ZIP_WORDS, ZIP_COMPANIONS),
  (ctx) => seq(ctx, set("post"), set("code", "cd")),
);

const BIRTH_WORDS = set("birth", "birthday", "birthdate", "birthdt", "dob", "bday");
const BIRTH_PART = set("yy", "yyyy", "year", "mm", "month");
const BIRTH_NOT = set("weight", "order", "rate", "place", "country", "cnt", "count");
const birthHigh: NameRule = (ctx) => {
  const found = first(ctx, BIRTH_WORDS);
  return found !== undefined && !ctx.tokens.some((t) => BIRTH_PART.has(t) || BIRTH_NOT.has(t)) ? found : undefined;
};
const birthMedium: NameRule = (ctx) => {
  const found = first(ctx, BIRTH_WORDS);
  return found !== undefined && ctx.tokens.some((t) => BIRTH_PART.has(t)) && !ctx.tokens.some((t) => BIRTH_NOT.has(t)) ? `${found}_${ctx.tokens.find((t) => BIRTH_PART.has(t))}` : undefined;
};

const ACCOUNT_WORDS = set("account", "acct", "acnt");
const accountHigh: NameRule = anyOf(pair(["account", "acct", "acnt"], NUMBER_WORDS), pair(["bank"], ["acct", "account", "acnt"]), word("accountno", "acctno", "bankaccount"));
const accountMedium: NameRule = (ctx) => lone(ctx, ACCOUNT_WORDS);
const NUMERIC_TYPE = /^(small|big|tiny|medium)?(int|integer|serial|decimal|numeric|float|double|real|money|number)\b|^(int|integer)\d*/i;

const credentialHigh: NameRule = anyOf(word("password", "passwd", "pwd", "passcode", "secret", "apikey"), pair(["api", "access", "refresh", "private", "secret", "auth", "client"], ["key", "token", "secret"]));
const credentialMedium: NameRule = anyOf(
  (ctx) => lone(ctx, set("token", "salt")),
  pair(["pw", "pass", "password"], ["hash", "salt", "enc"]),
);

const IP_PREFIX = set("client", "remote", "user", "usr", "login", "clnt", "src", "source", "access", "real");
const ipHigh: NameRule = anyOf(pair(["ip"], ["addr", "address"]), word("ipaddr", "ipaddress"), (ctx) => {
  const index = ctx.tokens.indexOf("ip");
  return index > 0 && IP_PREFIX.has(ctx.tokens[index - 1]) ? `${ctx.tokens[index - 1]}_ip` : undefined;
});
const ipMedium: NameRule = (ctx) => lone(ctx, set("ip"));

const phoneHigh: NameRule = anyOf(
  word("phone", "mobile", "cellphone", "handphone", "hphone", "mphone", "telephone", "telno", "hpno", "mobileno"),
  pair(["tel", "hp", "mp", "cell"], NUMBER_WORDS),
);
const phoneMedium: NameRule = anyOf((ctx) => lone(ctx, set("tel")), (ctx) => lone(ctx, set("hp")), (ctx) => lone(ctx, set("cell")));

const emailHigh: NameRule = anyOf(word("email", "emailaddr"), pair(["e"], ["mail"]), pair(["mail"], ["addr", "address"]));
const emailMedium: NameRule = (ctx) => lone(ctx, set("mail"));

const residentHigh: NameRule = (ctx) => {
  const found = ctx.tokens.find((token) => token.includes("jumin"));
  if (found !== undefined) {
    return "jumin";
  }
  return anyOf(word("rrn", "ssn", "rrno"), pair(["resident", "resi", "rsdnt"], set("no", "num", "number", "id", "reg")))(ctx);
};
const residentMedium: NameRule = (ctx) => {
  const reg = anyOf(word("regno"), pair(["reg"], NUMBER_WORDS))(ctx);
  if (reg === undefined) {
    return undefined;
  }
  const personal = ctx.words.some((token) => PERSON_CONTEXT.has(token)) || ctx.objectWords.some((token) => PERSON_CONTEXT.has(token));
  return personal ? reg : undefined;
};

const cardHigh: NameRule = anyOf(pair(["card", "cc"], NUMBER_WORDS), word("cardno", "cardnum", "cardnumber", "ccnum", "ccno", "pan"));
const cardMedium: NameRule = (ctx) => lone(ctx, set("card"));

const licenseHigh: NameRule = (ctx) => {
  const driver = ctx.tokens.some((token) => token === "driver" || token === "drv" || token === "driving" || token === "driverlicense");
  const license = first(ctx, set("license", "licence", "lic", "driverlicense"));
  return driver && license !== undefined ? `driver_${license}` : undefined;
};
const licenseMedium: NameRule = pair(["license", "licence", "lic"], NUMBER_WORDS);

const locationHigh: NameRule = word("latitude", "longitude", "gps", "geolocation");
const locationMedium: NameRule = (ctx) => lone(ctx, set("lat", "lng", "lon"));

const SPECS: Spec[] = [
  {
    category: "resident_id",
    high: residentHigh,
    medium: residentMedium,
    commentHigh: /주민\s*등록\s*번호|주민\s*번호|외국인\s*등록\s*번호|외국인\s*번호|주민\s*등록|\bssn\b|social security|resident registration/i,
  },
  { category: "phone", high: phoneHigh, medium: phoneMedium, commentHigh: /전화|휴대\s*폰|휴대\s*전화|핸드\s*폰|연락처|폰\s*번호|\bphone\b|\bmobile\b|telephone/i },
  { category: "email", high: emailHigh, medium: emailMedium, commentHigh: /이메일|e-?mail|전자\s*우편/i, commentMedium: /메일/ },
  { category: "bank_account", high: accountHigh, medium: accountMedium, commentHigh: /계좌|bank account/i, typeOk: (type) => !NUMERIC_TYPE.test(type) },
  { category: "card_number", high: cardHigh, medium: cardMedium, commentHigh: /카드\s*번호|card\s*(number|no)\b/i, commentMedium: /신용\s*카드|체크\s*카드|credit card/i },
  {
    category: "address",
    high: addressHigh,
    medium: addressMedium,
    commentHigh: /(?<!(?:ip|이메일|메일|e-?mail|웹|url|mac|아이피)\s?)(?:주소|address)/i,
    commentMedium: /우편\s*번호|postal|zip\s*code/i,
  },
  { category: "birth_date", high: birthHigh, medium: birthMedium, commentHigh: /생년\s*월일|생일|출생|date of birth|birthday|\bdob\b/i },
  { category: "passport", high: word("passport", "psprt", "pspt"), commentHigh: /여권|passport/i },
  { category: "driver_license", high: licenseHigh, medium: licenseMedium, commentHigh: /운전\s*면허|driver'?s?\s*licen[cs]e/i },
  {
    category: "person_name",
    high: never,
    medium: personNameMedium,
    commentHigh: /성명|성함|^\s*이름|(?:고객|환자|회원|사용자|직원|이용자|가입자|신청자|예금주|수취인|담당자|대표자|보호자|학생|사원)\s*(?:명(?![가-힣])|이름|성명)|예금주/,
    veto: (ctx) => ctx.words.some((token) => NON_PERSON_CONTEXT.has(token)),
    typeOk: (type) => !NUMERIC_TYPE.test(type),
  },
  { category: "credential", high: credentialHigh, medium: credentialMedium, commentHigh: /비밀번호|패스워드|비번|password|passwd/i },
  { category: "ip_address", high: ipHigh, medium: ipMedium, commentHigh: /ip\s*(?:주소|address)|아이피/i },
  { category: "location", high: locationHigh, medium: locationMedium, commentHigh: /위도|경도|\bgps\b|latitude|longitude/i, commentMedium: /좌표/ },
];

// ── global exclusions ───────────────────────────────────────────────────────────────────────────────────────
/** `phone_yn`, `card_cnt`, `addr_cd`: flags, counts, types and codes of a thing are not the thing. */
const EXCLUDED_SUFFIX = set("yn", "cnt", "count", "type", "typ", "cd", "code", "flag", "flg");
/** …except the postal code itself. */
const POSTAL = set("zip", "zipcode", "postcode", "postal", "postalcode", "post");

const BOOLEAN_TYPE = /^(bool|boolean|bit|tinyint\(1\)|n?char\(1\)|n?varchar2?\(1\)|number\(1\))$/i;
const DATE_TYPE = /date|time|interval|year/i;

function typeOf(dataType: string | undefined): string {
  return (dataType ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

function commentMatch(regex: RegExp, text: string): string | undefined {
  const match = regex.exec(text);
  return match ? match[0].trim() : undefined;
}

const HANGUL = /[가-힣]/;
const RANK: Record<Tier, number> = { medium: 1, high: 2 };

/**
 * The most likely sensitive category of a column, or undefined. The same call repeated gives the same answer.
 * `reasons` are `name:<tokens>` / `comment:<word>`.
 */
export function detectSensitiveColumn(column: SensitiveColumnInput, object?: SensitiveObjectInput): SensitiveCandidateDto | undefined {
  const tokens = tokenizeColumnName(column.name);
  if (tokens.length === 0) {
    return undefined;
  }
  const dataType = typeOf(column.dataType);
  if (dataType !== "" && BOOLEAN_TYPE.test(dataType)) {
    return undefined;
  }
  const last = tokens[tokens.length - 1];
  if (tokens.length > 1 && EXCLUDED_SUFFIX.has(last) && !tokens.some((token) => POSTAL.has(token))) {
    return undefined;
  }

  const ctx: Ctx = { tokens, words: tokens.filter((token) => !/^[0-9]+$/.test(token)), objectWords: object ? tokenizeColumnName(object.name) : [], dataType };
  const dateLike = dataType !== "" && DATE_TYPE.test(dataType);
  const commentText = [column.comment, column.teamComment].filter((text): text is string => typeof text === "string" && text !== "").join(" \n ");
  const hangulName = HANGUL.test(column.name) ? column.name : "";

  let best: { spec: Spec; tier: Tier; reasons: string[] } | undefined;
  for (const spec of SPECS) {
    if (dateLike && spec.category !== "birth_date") {
      continue;
    }
    if (spec.typeOk && dataType !== "" && !spec.typeOk(dataType)) {
      continue;
    }
    if (spec.veto?.(ctx)) {
      continue;
    }
    let nameHit: Hit | undefined;
    const high = spec.high(ctx);
    if (high !== undefined) {
      nameHit = { tier: "high", reason: `name:${high}` };
    } else {
      const medium = spec.medium?.(ctx);
      if (medium !== undefined) {
        nameHit = { tier: "medium", reason: `name:${medium}` };
      } else if (hangulName !== "") {
        const korean = spec.commentHigh && commentMatch(spec.commentHigh, hangulName);
        if (korean) {
          nameHit = { tier: "high", reason: `name:${korean}` };
        }
      }
    }
    let commentHit: Hit | undefined;
    if (commentText !== "") {
      const found = spec.commentHigh && commentMatch(spec.commentHigh, commentText);
      if (found) {
        commentHit = { tier: "high", reason: `comment:${found}` };
      } else {
        const mediumFound = spec.commentMedium && commentMatch(spec.commentMedium, commentText);
        if (mediumFound) {
          commentHit = { tier: "medium", reason: `comment:${mediumFound}` };
        }
      }
    }
    if (!nameHit && !commentHit) {
      continue;
    }
    const tier: Tier = [nameHit, commentHit].some((hit) => hit?.tier === "high") ? "high" : "medium";
    if (!best || RANK[tier] > RANK[best.tier]) {
      best = { spec, tier, reasons: [nameHit?.reason, commentHit?.reason].filter((reason): reason is string => reason !== undefined) };
    }
  }
  return best ? { category: best.spec.category, confidence: best.tier, reasons: best.reasons } : undefined;
}
