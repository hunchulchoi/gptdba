import type { AuditEventDto, AuditAction } from "@gptdba/core";

/**
 * Audit classification (GPTWEB-31 §1): the ONE table that decides, per registered `/api` route, what is recorded —
 * or that it is deliberately not (`"skip"`). A test enumerates `app.apiRoutes` and fails for a route missing here,
 * so a new route cannot be added unclassified.
 *
 * Nothing in a rule can store a value from the request: `target` is an id taken from the route, `details` is
 * built from names, lengths and enum-checked flags only, and `sanitizeDetails` drops every key that is not in
 * `AUDIT_DETAIL_KEYS` (the list the secret-scan test also checks against).
 */

const API = "/api/v1";

export type AuditCategory = AuditEventDto["category"];
export type AuditDetails = NonNullable<AuditEventDto["details"]>;

/** The only keys `details` may ever contain. */
export const AUDIT_DETAIL_KEYS = ["fields", "format", "queryLength", "hard", "enabled", "grantCount", "collectionId", "fromCollection", "toCollection", "tool", "depth", "masked", "rows", "mode", "dryRun", "count", "stage", "decision"] as const;

export interface AuditContext {
  params: Record<string, string | undefined>;
  query: Record<string, unknown>;
  body: unknown;
  /** Counts the handler reported (`request.auditExtra`). */
  extra?: { masked?: number; rows?: number; count?: number; format?: string };
}

export interface AuditRule {
  action: AuditAction | ((ctx: AuditContext) => AuditAction);
  category: AuditCategory;
  /** Action used instead when the request did not succeed (login: `auth.login` / `auth.login_failed`). */
  failedAction?: AuditAction;
  /** Authentication method of routes that log someone in (the request carries no session yet). */
  authMethod?: "password" | "passkey";
  /** Records the attempted login name (lowercased, 64 characters) when no user is known: password login only. */
  attemptedLogin?: boolean;
  target?: (ctx: AuditContext) => string | undefined;
  details?: (ctx: AuditContext) => AuditDetails | undefined;
  /** Ids only the response knows (a created resource). Called with the parsed JSON body of a 2xx response. */
  fromResponse?: (body: Record<string, unknown>) => { target?: string };
}

export type AuditEntry = AuditRule | "skip";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const param = (name: string) => (ctx: AuditContext): string | undefined => ctx.params[name];
const bodyObject = (ctx: AuditContext): Record<string, unknown> => (typeof ctx.body === "object" && ctx.body !== null && !Array.isArray(ctx.body) ? (ctx.body as Record<string, unknown>) : {});

/** Names of the allowed body properties that the request actually sent. Values never leave this function. */
const fieldsOf = (allowed: readonly string[], pick: (ctx: AuditContext) => Record<string, unknown> = bodyObject) => (ctx: AuditContext): AuditDetails | undefined => {
  const body = pick(ctx);
  const fields = allowed.filter((name) => Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined);
  return fields.length > 0 ? { fields } : undefined;
};

const idOf = (key: string) => (body: Record<string, unknown>): { target?: string } => (typeof body[key] === "string" ? { target: body[key] as string } : {});

const uuidQuery = (ctx: AuditContext, name: string): string | undefined => {
  const value = ctx.query[name];
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
};

const collectionDetail = (ctx: AuditContext): AuditDetails | undefined => {
  const collectionId = uuidQuery(ctx, "collection");
  return collectionId ? { collectionId } : undefined;
};

const CONNECTION_FIELDS = ["name", "adapterId", "host", "port", "databaseName", "username", "options", "password"] as const;
const DIAGRAM_FIELDS = ["name", "objectIds", "includeDisconnected", "expandDepth", "expandDirection", "maxNodes", "edgeSources", "visibility"] as const;
const COMPARISON_FIELDS = ["name", "baseConnectionId", "targetConnectionId", "schemaMap", "options"] as const;
const WORD_FIELDS = ["name", "abbreviation", "englishName", "description", "synonyms", "isClassWord"] as const;
const DOMAIN_FIELDS = ["name", "group", "dataType", "length", "scale", "description"] as const;
const TERM_FIELDS = ["name", "columnName", "wordIds", "domainId", "description"] as const;
const RELATION_FIELDS = ["relationType", "sourceTableId", "sourceColumnId", "targetTableId", "targetColumnId", "label", "note"] as const;

const read = (action: AuditAction, extra: Partial<AuditRule> = {}): AuditRule => ({ action, category: "read", ...extra });
const write = (action: AuditAction, extra: Partial<AuditRule> = {}): AuditRule => ({ action, category: "write", ...extra });
const admin = (action: AuditRule["action"], extra: Partial<AuditRule> = {}): AuditRule => ({ action, category: "admin", ...extra });
const auth = (action: AuditAction, extra: Partial<AuditRule> = {}): AuditRule => ({ action, category: "auth", ...extra });

const CID = `${API}/connections/:cid`;

/** Keyed by `METHOD route-template`. HEAD requests use the GET entry. */
export const AUDIT_RULES: Record<string, AuditEntry> = {
  // ── not recorded ──────────────────────────────────────────────────────
  [`GET ${API}/health`]: "skip",
  [`GET ${API}/auth/me`]: "skip",
  [`GET ${API}/adapters`]: "skip",
  [`GET ${API}/users`]: "skip", // directory lookup while typing in a picker
  [`GET ${API}/connections`]: "skip", // list for the sidebar
  [`GET ${API}/me/tokens`]: "skip",
  [`GET ${API}/auth/passkeys`]: "skip",
  [`POST ${API}/auth/passkeys/register/options`]: "skip", // a challenge; the verification is recorded
  [`POST ${API}/auth/passkeys/login/options`]: "skip",
  [`GET ${CID}/collections`]: "skip",
  [`GET ${CID}/collections/:colId`]: "skip", // polled while a collection runs
  [`GET ${CID}/exclusions`]: "skip",
  [`GET ${CID}/schemas`]: "skip",
  [`GET ${CID}/objects`]: "skip",
  [`GET ${CID}/objects/:oid/columns`]: "skip", // sub-queries of the object screen (the object view is recorded)
  [`GET ${CID}/objects/:oid/keys`]: "skip",
  [`GET ${CID}/objects/:oid/indexes`]: "skip",
  [`GET ${CID}/semantic`]: "skip",
  [`GET ${CID}/diagrams`]: "skip",
  [`GET ${CID}/diagrams/:did`]: "skip",
  [`GET ${CID}/sensitive`]: "skip", // metadata-only list of candidates and decisions (decisions are recorded)
  [`GET ${CID}/classification`]: "skip", // opt-in state and progress (changes are recorded)
  [`GET ${CID}/classification/usage`]: "skip", // counters of the usage ledger (no request content); pause/resume are recorded
  [`GET ${CID}/classifications`]: "skip", // the list screen
  [`GET ${CID}/objects/:oid/classification`]: "skip", // a stored recommendation (requests and decisions are recorded)
  [`GET ${CID}/objects/:oid/evidence`]: "skip", // redacted evidence stored earlier; creating it (POST) is recorded
  [`GET ${CID}/overlays/relations`]: "skip",
  [`GET ${CID}/overlays/history`]: "skip",
  [`GET ${CID}/overlays/tags`]: "skip",
  [`GET ${CID}/overlays/objects`]: "skip",
  [`GET ${CID}/favorites`]: "skip",
  [`GET ${API}/comparisons`]: "skip",
  [`GET ${API}/comparisons/:id`]: "skip",
  [`GET ${API}/glossary`]: "skip", // the whole dictionary, loaded by the glossary screen and the naming screens
  [`GET ${API}/glossary/template.xlsx`]: "skip",
  [`GET ${CID}/naming`]: "skip", // paged violation list (approvals and revocations are recorded)

  // ── auth ──────────────────────────────────────────────────────────────
  [`POST ${API}/auth/login`]: auth("auth.login", { failedAction: "auth.login_failed", authMethod: "password", attemptedLogin: true }),
  [`POST ${API}/auth/logout`]: auth("auth.logout"),
  [`POST ${API}/auth/password`]: auth("auth.password_change"),
  [`POST ${API}/auth/passkeys/login/verify`]: auth("auth.passkey_login", { failedAction: "auth.passkey_login_failed", authMethod: "passkey" }),
  [`POST ${API}/auth/passkeys/register/verify`]: auth("passkey.register"),
  [`PATCH ${API}/auth/passkeys/:id`]: auth("passkey.rename", { target: param("id") }),
  [`DELETE ${API}/auth/passkeys/:id`]: auth("passkey.remove", { target: param("id") }),
  [`POST ${API}/me/tokens`]: auth("token.create", { details: fieldsOf(["name", "expiresInDays"]), fromResponse: (body) => idOf("id")((body.token ?? {}) as Record<string, unknown>) }),
  [`DELETE ${API}/me/tokens/:id`]: auth("token.revoke", { target: param("id") }),

  // ── admin ─────────────────────────────────────────────────────────────
  [`POST ${API}/connections`]: admin("connection.create", { details: fieldsOf(CONNECTION_FIELDS), fromResponse: idOf("id") }),
  [`POST ${API}/connections/test`]: admin("connection.test"), // unsaved settings: the body (incl. the password) is never recorded
  [`PATCH ${CID}`]: admin("connection.update", { details: fieldsOf(CONNECTION_FIELDS) }),
  [`DELETE ${CID}`]: admin((ctx) => (ctx.query.hard === "true" ? "connection.delete" : "connection.archive"), { details: (ctx) => (ctx.query.hard === "true" ? { hard: true } : undefined) }),
  [`GET ${CID}/permissions`]: admin("grants.view"),
  [`PUT ${CID}/permissions`]: admin("grants.replace", {
    details: (ctx) => {
      const grants = bodyObject(ctx).grants;
      return Array.isArray(grants) ? { grantCount: grants.length } : undefined;
    },
  }),
  [`POST ${API}/users`]: admin("user.create", { details: fieldsOf(["login", "displayName", "password", "isSystemAdmin"]), fromResponse: idOf("id") }),
  [`PATCH ${API}/users/:uid`]: admin("user.update", { target: param("uid"), details: fieldsOf(["displayName", "disabled", "isSystemAdmin", "password"]) }),
  [`GET ${API}/admin/users/:uid/passkeys`]: admin("passkey.admin_view", { target: param("uid") }),
  [`DELETE ${API}/admin/users/:uid/passkeys`]: admin("passkey.admin_reset", { target: param("uid") }),
  [`PUT ${CID}/semantic`]: admin("semantic.update", {
    details: (ctx) => (typeof bodyObject(ctx).enabled === "boolean" ? { enabled: bodyObject(ctx).enabled as boolean } : undefined),
  }),
  [`POST ${CID}/semantic/retry`]: admin("semantic.retry"),
  // GPTWEB-33: the opt-in sends metadata to an external model, so who switched it on and up to which stage is recorded.
  [`PUT ${CID}/classification`]: admin("classification.settings", {
    details: (ctx) => {
      const body = bodyObject(ctx);
      const details: AuditDetails = {};
      if (typeof body.enabled === "boolean") details.enabled = body.enabled;
      if (body.maxStage === 1 || body.maxStage === 2 || body.maxStage === 3) details.stage = body.maxStage;
      return Object.keys(details).length > 0 ? details : undefined;
    },
  }),
  [`POST ${CID}/classification/retry`]: admin("classification.retry"),
  [`POST ${CID}/classification/pause`]: admin("classification.pause"),
  [`POST ${CID}/classification/resume`]: admin("classification.resume"),
  [`GET ${API}/admin/audit`]: admin("audit.view"),
  [`GET ${API}/admin/audit/export`]: admin("audit.export"),
  // GPTWEB-28: the team glossary is edited by system admins only; values (names, descriptions) are never recorded, only field names and counts.
  [`POST ${API}/glossary/words`]: admin("glossary.word.create", { details: fieldsOf(WORD_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${API}/glossary/words/:id`]: admin("glossary.word.update", { target: param("id"), details: fieldsOf(WORD_FIELDS) }),
  [`DELETE ${API}/glossary/words/:id`]: admin("glossary.word.delete", { target: param("id") }),
  [`POST ${API}/glossary/domains`]: admin("glossary.domain.create", { details: fieldsOf(DOMAIN_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${API}/glossary/domains/:id`]: admin("glossary.domain.update", { target: param("id"), details: fieldsOf(DOMAIN_FIELDS) }),
  [`DELETE ${API}/glossary/domains/:id`]: admin("glossary.domain.delete", { target: param("id") }),
  [`POST ${API}/glossary/terms`]: admin("glossary.term.create", { details: fieldsOf(TERM_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${API}/glossary/terms/:id`]: admin("glossary.term.update", { target: param("id"), details: fieldsOf(TERM_FIELDS) }),
  [`DELETE ${API}/glossary/terms/:id`]: admin("glossary.term.delete", { target: param("id") }),
  [`POST ${API}/glossary/import`]: admin("glossary.import", {
    details: (ctx) => {
      const details: AuditDetails = { mode: ctx.query.mode === "replace" ? "replace" : "merge", dryRun: ctx.query.dryRun === "true" };
      if (ctx.extra?.format) details.format = ctx.extra.format;
      if (typeof ctx.extra?.count === "number") details.count = ctx.extra.count;
      return details;
    },
  }),

  // ── read ──────────────────────────────────────────────────────────────
  [`GET ${CID}`]: read("connection.view"),
  [`GET ${CID}/objects/:oid`]: read("object.view", { target: param("oid"), details: collectionDetail }),
  [`GET ${CID}/objects/:oid/ddl`]: read("object.ddl", { target: param("oid"), details: collectionDetail }),
  [`GET ${CID}/objects/:oid/preview`]: read("object.preview", {
    target: param("oid"),
    details: (ctx) => {
      const details: AuditDetails = { ...collectionDetail(ctx) };
      if (ctx.extra?.masked) details.masked = ctx.extra.masked; // how many confirmed-sensitive columns were hidden (GPTWEB-29)
      if (typeof ctx.extra?.rows === "number") details.rows = ctx.extra.rows; // returned row COUNT only, never a value (GPTWEB-14)
      return Object.keys(details).length > 0 ? details : undefined;
    },
  }),
  [`GET ${CID}/objects/:oid/dependencies`]: read("object.dependencies", { target: param("oid"), details: collectionDetail }),
  [`GET ${CID}/export`]: read("export.definitions", { details: (ctx) => (ctx.query.format === "xlsx" || ctx.query.format === "md" ? { format: ctx.query.format } : undefined) }),
  [`GET ${CID}/changes`]: read("schema.changes", {
    details: (ctx) => {
      const details: AuditDetails = {};
      const from = uuidQuery(ctx, "from");
      const to = uuidQuery(ctx, "to");
      if (from) details.fromCollection = from;
      if (to) details.toCollection = to;
      return Object.keys(details).length > 0 ? details : undefined;
    },
  }),
  [`GET ${CID}/changes/objects/:oid`]: read("schema.object_changes", { target: param("oid") }),
  [`GET ${CID}/search`]: read("search.query", { details: (ctx) => ({ queryLength: typeof ctx.query.q === "string" ? ctx.query.q.length : 0 }) }),
  [`GET ${CID}/graph`]: read("graph.view", { details: collectionDetail }),
  [`POST ${CID}/graph`]: read("graph.view", { details: collectionDetail }),
  [`GET ${CID}/diagrams/:did/graph`]: read("diagram.graph", { target: param("did") }),
  [`GET ${API}/glossary/export`]: read("glossary.export", { details: (ctx) => (ctx.query.format === "xlsx" || ctx.query.format === "csv" ? { format: ctx.query.format } : undefined) }),
  [`GET ${CID}/naming/term-columns`]: read("naming.term_columns", { details: (ctx) => ({ queryLength: typeof ctx.query.term === "string" ? ctx.query.term.length : 0 }) }),
  [`GET ${API}/comparisons/:id/result`]: read("comparison.result", { target: param("id") }),
  [`GET ${API}/comparisons/:id/result/objects/:oid`]: read("comparison.object", { target: param("id") }),
  [`GET ${API}/comparisons/:id/export`]: read("comparison.export", { target: param("id"), details: (ctx) => (ctx.query.format === "xlsx" || ctx.query.format === "md" ? { format: ctx.query.format } : undefined) }),

  // ── write ─────────────────────────────────────────────────────────────
  [`POST ${CID}/test`]: write("connection.test"),
  [`POST ${CID}/collections`]: write("collection.start", { fromResponse: idOf("collectionId") }),
  [`POST ${CID}/collections/:colId/cancel`]: write("collection.cancel", { target: param("colId") }),
  [`PUT ${CID}/collections/:colId/pin`]: write("collection.pin", { target: param("colId") }),
  [`DELETE ${CID}/collections/:colId/pin`]: write("collection.unpin", { target: param("colId") }),
  [`PUT ${CID}/exclusions`]: write("exclusions.update", { details: fieldsOf(["tableIds", "patterns"]) }),
  [`PUT ${CID}/overlays/objects/:oid`]: write("overlay.object.update", { target: param("oid"), details: fieldsOf(["comment", "note", "tags", "usageStatus"]) }),
  [`DELETE ${CID}/overlays/objects/:oid`]: write("overlay.object.delete", { target: param("oid") }),
  [`PUT ${CID}/overlays/columns/:columnId`]: write("overlay.column.update", { target: param("columnId"), details: fieldsOf(["comment", "note", "personalInfo", "encrypted"]) }),
  [`DELETE ${CID}/overlays/columns/:columnId`]: write("overlay.column.delete", { target: param("columnId") }),
  [`POST ${CID}/sensitive/decisions`]: write("sensitive.decide"),
  [`POST ${CID}/objects/:oid/classification`]: write("classification.request", { target: param("oid"), details: (ctx) => (typeof bodyObject(ctx).stage === "number" ? { stage: bodyObject(ctx).stage as number } : undefined) }),
  [`POST ${CID}/objects/:oid/classification/decision`]: write("classification.decide", {
    target: param("oid"),
    details: (ctx) => {
      const decision = bodyObject(ctx).decision;
      return decision === "accepted" || decision === "modified" || decision === "rejected" ? { decision } : undefined;
    },
  }),
  [`POST ${CID}/objects/:oid/evidence`]: write("evidence.extract", { target: param("oid") }), // reads the source database
  [`POST ${CID}/naming/exceptions`]: admin("naming.exception_approve", {
    details: (ctx) => {
      const items = bodyObject(ctx).items;
      return Array.isArray(items) ? { count: items.length } : undefined;
    },
  }),
  [`DELETE ${CID}/naming/exceptions`]: admin("naming.exception_revoke", { target: (ctx) => (typeof ctx.query.columnId === "string" ? ctx.query.columnId.slice(0, 128) : undefined) }),
  [`POST ${CID}/overlays/relations`]: write("relation.create", { details: fieldsOf(RELATION_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${CID}/overlays/relations/:rid`]: write("relation.update", { target: param("rid"), details: fieldsOf(RELATION_FIELDS) }),
  [`DELETE ${CID}/overlays/relations/:rid`]: write("relation.delete", { target: param("rid") }),
  [`PUT ${CID}/favorites/:oid`]: write("favorite.add", { target: param("oid") }),
  [`DELETE ${CID}/favorites/:oid`]: write("favorite.remove", { target: param("oid") }),
  [`POST ${CID}/diagrams`]: write("diagram.create", { details: fieldsOf(DIAGRAM_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${CID}/diagrams/:did`]: write("diagram.update", {
    target: param("did"),
    details: fieldsOf(DIAGRAM_FIELDS, (ctx) => {
      const patch = bodyObject(ctx).patch;
      return typeof patch === "object" && patch !== null && !Array.isArray(patch) ? (patch as Record<string, unknown>) : {};
    }),
  }),
  [`PATCH ${CID}/diagrams/:did/layout`]: write("diagram.layout", { target: param("did") }),
  [`DELETE ${CID}/diagrams/:did`]: write("diagram.delete", { target: param("did") }),
  [`POST ${API}/comparisons`]: write("comparison.create", { details: fieldsOf(COMPARISON_FIELDS), fromResponse: idOf("id") }),
  [`PUT ${API}/comparisons/:id`]: write("comparison.update", { target: param("id"), details: fieldsOf(COMPARISON_FIELDS) }),
  [`DELETE ${API}/comparisons/:id`]: write("comparison.delete", { target: param("id") }),
};

/** The rule of a registered route, or undefined when it is not classified (a bug the coverage test catches). */
export function auditRuleFor(method: string, routeUrl: string): AuditEntry | undefined {
  const verb = method === "HEAD" ? "GET" : method;
  return AUDIT_RULES[`${verb} ${routeUrl}`];
}

/** Keeps only allow-listed keys with small, plain values. Anything else is dropped, never stored. */
export function sanitizeDetails(details: AuditDetails | undefined): AuditDetails | undefined {
  if (!details) {
    return undefined;
  }
  const out: AuditDetails = {};
  for (const key of AUDIT_DETAIL_KEYS) {
    const value = details[key];
    if (typeof value === "string") out[key] = value.slice(0, 128);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value)) out[key] = value.filter((item): item is string => typeof item === "string").slice(0, 30).map((item) => item.slice(0, 64));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
