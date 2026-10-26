import type { CollectionStatus } from "../ports/collectionJobs";
import type { DiagramDefinition, DiagramLayout } from "../domain/diagram";
import type { DependencyOrigin, ErdGraph, ForeignKeyMetadata, IndexMetadata, PrimaryKeyMetadata, SchemaObjectKind } from "../domain/types";

/** Uniform error body returned by every non-2xx API response. */
export interface ApiError {
  code: string;
  message: string;
}

export function isApiError(value: unknown): value is ApiError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.message === "string";
}

export interface HealthDbConnected {
  connected: true;
  extensions: Record<string, string>;
}

export interface HealthDbUnreachable {
  connected: false;
  /** Error code only (e.g. ECONNREFUSED); never a message or connection string. */
  error: string;
}

/** Application schema migration state: the server refuses API traffic while `current` is behind `expected`. */
export interface HealthSchemaStatus {
  expected: number;
  /** Newest applied migration; null when the schema was never migrated or could not be read. */
  current: number | null;
  ok: boolean;
  /** Error code only (e.g. TIMEOUT) when the check itself failed; never a message. */
  error?: string;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  db: HealthDbConnected | HealthDbUnreachable;
  /** Present when the server was started with a schema version check. */
  schema?: HealthSchemaStatus;
  /** `active` = this instance runs collections (holds the collector lease); `standby` = another instance does. */
  collector?: "active" | "standby";
  /** Deployed build (`GPTDBA_VERSION`, normally the release tag); absent when the server was started without one. */
  version?: string;
}

// ── GPTWEB-7: collections, exclusions, collected metadata, source access ───────────────────────────────────
// DTOs of `/api/v1/connections/:cid/...`. Every metadata read says which connection and collection answered.

/** Where a run is. `queued` = pending, `done` = published; the three in between only exist while it runs. */
export type CollectionPhase = "queued" | "connecting" | "collecting" | "saving" | "done" | "failed";

export interface CollectionCountsDto {
  objects: number;
  columns: number;
  foreignKeys: number;
}

export interface CollectionSummaryDto {
  id: string;
  connectionId: string;
  status: CollectionStatus;
  phase: CollectionPhase;
  requestedBy: { id: string; login: string | null } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  publishedAt: string | null;
  pinned: boolean;
  adapterId: string;
  serverVersion: string | null;
  /** Present once published. */
  counts: CollectionCountsDto | null;
  /** Safe code and fixed message of a failed run (never driver text). */
  errorCode: string | null;
  errorMessage: string | null;
  source: "adapter" | "import";
}

export interface CollectionDetailDto extends CollectionSummaryDto {
  warnings: string[];
}

export interface CollectionListResponse {
  connectionId: string;
  collections: CollectionSummaryDto[];
  nextCursor?: string;
}

export interface StartCollectionResponse {
  collectionId: string;
  status: "pending";
}

export interface ConnectionTestResponse {
  ok: boolean;
  /** Fixed, safe text. */
  message: string;
  serverVersion?: string;
  latencyMs: number;
}

export interface ExclusionRulesResponse {
  connectionId: string;
  tableIds: string[];
  patterns: string[];
}

/** Which connection and collection version a metadata read was answered from. */
export interface CollectionScoped {
  connectionId: string;
  collectionId: string;
}

export interface SchemaDto {
  id: string;
  name: string;
}

export interface SchemasResponse extends CollectionScoped {
  schemas: SchemaDto[];
}

export interface ObjectSummaryDto {
  id: string;
  schemaId: string;
  schemaName: string;
  name: string;
  kind: SchemaObjectKind;
  comment?: string;
  objectStatus?: "valid" | "invalid";
  /** Table/view only: optimizer-statistics ESTIMATE, absent when unknown. */
  rowCount?: number;
  rowCountAnalyzedAt?: string;
  /** Routines only. */
  signature?: string[];
  /** Triggers only. */
  tableId?: string;
}

export interface ObjectsResponse extends CollectionScoped {
  objects: ObjectSummaryDto[];
  nextCursor?: string;
}

export interface ObjectOverlayDto {
  version: number;
  usageStatus?: "active" | "inactive" | "temporary";
  usageStatusSource?: "auto" | "manual";
  comment?: string;
  note?: string;
  tags: string[];
  updatedAt: string;
}

export interface ColumnOverlayDto {
  version: number;
  comment?: string;
  note?: string;
  /** Mirror of `sensitive.status === "confirmed"` (GPTWEB-29; the decision is the single truth). */
  personalInfo: boolean;
  encrypted: boolean;
  /** GPTWEB-29 team decision (confirmed or dismissed); absent when undecided. */
  sensitive?: { status: "confirmed" | "dismissed"; category: SensitiveCategory };
  updatedAt: string;
}

export interface ObjectDetailResponse extends CollectionScoped {
  object: ObjectSummaryDto;
  /** The user-owned annotation, kept apart from collected data; null when none. */
  overlay: ObjectOverlayDto | null;
  /** The overlay comment when set, else the collected comment. */
  effectiveComment?: string;
}

export interface ColumnDto {
  id: string;
  name: string;
  ordinal: number;
  dataType: string;
  defaultValue?: string;
  nullable: boolean;
  comment?: string;
  overlay: ColumnOverlayDto | null;
  effectiveComment?: string;
  /** GPTWEB-29: the team decision (same as `overlay.sensitive`, repeated for convenience). */
  sensitive?: { status: "confirmed" | "dismissed"; category: SensitiveCategory };
  /** GPTWEB-29: metadata-only detection result; present only while the column is undecided. */
  candidate?: SensitiveCandidateDto;
}

export interface ColumnsResponse extends CollectionScoped {
  objectId: string;
  columns: ColumnDto[];
}

export interface KeysResponse extends CollectionScoped {
  objectId: string;
  primaryKeys: PrimaryKeyMetadata[];
  /** Foreign keys the object takes part in, as source or as target. */
  foreignKeys: ForeignKeyMetadata[];
}

export interface IndexesResponse extends CollectionScoped {
  objectId: string;
  indexes: IndexMetadata[];
}

export interface GraphResponse extends CollectionScoped {
  graph: ErdGraph;
}

export interface DdlResponse extends CollectionScoped {
  objectId: string;
  kind: SchemaObjectKind;
  ddl: string;
}

export interface PreviewResponse extends CollectionScoped {
  objectId: string;
  columns: string[];
  rows: string[][];
  limit: number;
  truncated: boolean;
  /** GPTWEB-29: names of confirmed-sensitive columns whose values were replaced with "••••" for this user. */
  maskedColumns?: string[];
}

// ── GPTWEB-9: lexical metadata search ──────────────────────────────────────────────────────────────────────────

/** Mirrors `SearchReason` of the SearchBackend port; `detail` is a short human-readable explanation. */
export interface SearchReasonDto {
  mode: "exact" | "partial" | "semantic";
  detail: string;
}

export interface SearchHitDto {
  /** Summary from the latest published collection (hits whose object no longer exists there are dropped). */
  object: ObjectSummaryDto;
  /** Normalized to (0, 1]; ordering is exact > partial > semantic, then score. */
  score: number;
  reasons: SearchReasonDto[];
  /** GPTWEB-29: confirmed sensitive columns of the object (name and category only). Absent when there are none. */
  sensitiveColumns?: { columnId: string; name: string; category: SensitiveCategory }[];
}

/** `GET /connections/:cid/search?q=&kind=&schema=&limit=&cursor=`. `collectionId` = latest published collection. */
export interface SearchResponseDto extends CollectionScoped {
  query: string;
  hits: SearchHitDto[];
  nextCursor?: string;
  /** Modes that could not be served (e.g. semantic backend down) — results fell back to the others. */
  degraded: { mode: "exact" | "partial" | "semantic"; code: string }[];
  /** Collection the search index reflects; differs from `collectionId` while re-indexing. Null = not indexed yet. */
  indexedCollectionId: string | null;
  /**
   * Semantic part of this search (GPTWEB-19): `off` = not available/enabled for the connection, `partial` = some documents
   * still pending (results may miss them), `ready`, `failed` = provider error (lexical results only, see `degraded`).
   */
  semantic?: "off" | "partial" | "ready" | "failed";
  /**
   * GPTWEB-28: the query is exactly a standard term or word name (고객번호), so its physical name(s) (CUST_NO) were searched
   * too and merged into `hits`. Only on the first page. Absent when nothing was expanded.
   */
  expandedFrom?: { query: string; physical: string[] };
}

// ── GPTWEB-10: saved diagrams and ERD graphs ───────────────────────────────────────────────────────────────────

/** A saved diagram as the viewer sees it. `layout` is the owner's stored layout. */
export interface DiagramDto extends DiagramDefinition {
  id: string;
  connectionId: string;
  ownerId: string;
  /** Display name of the owner; null when unknown. */
  ownerName: string | null;
  /** True when the viewer owns it (only the owner can change, re-layout or delete it). */
  isOwner: boolean;
  layout: DiagramLayout;
  /** Optimistic lock for the definition; layout saves do not bump it. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DiagramListResponse {
  /** Without `layout` (list view); most recently updated first. */
  diagrams: Omit<DiagramDto, "layout">[];
}

/** Input of the ad-hoc graph query and the graph of a saved diagram: what to draw. */
export interface GraphQueryDto {
  objectIds: string[];
  /** 0 = only the picked objects; 1/2 = add FK neighbours that many hops away. */
  expandDepth: 0 | 1 | 2;
  expandDirection: "both" | "in" | "out";
  maxNodes: number;
  /** Keep picked objects that have no edge to any other drawn node (default true). */
  includeDisconnected: boolean;
  /** `dependency` draws catalog/parsed dependency edges between drawn nodes (no expansion along them). */
  edgeSources: ("explicit" | "inferred" | "semantic" | "dependency")[];
}

export interface GraphColumnDto {
  id: string;
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
}

export interface GraphNodeDto {
  id: string;
  kind: SchemaObjectKind;
  schemaId: string;
  schemaName: string;
  name: string;
  comment?: string;
  columns: GraphColumnDto[];
  /** True for objects the user picked; false for ones added by expansion. */
  seed: boolean;
}

/**
 * `fk` = foreign key collected from the database; `virtual_fk` = team overlay relation declared as a FK;
 * `semantic` = team overlay relation that is not a key; `inferred` = name-based guess (only when requested and supported);
 * `dependency` = source uses target (view reads table, ...); `label` is "catalog" or "parsed".
 */
export type GraphEdgeKind = "fk" | "virtual_fk" | "semantic" | "inferred" | "dependency";

export interface GraphEdgeDto {
  /** Unique within the response (FK id or relation id, never derived from labels). */
  id: string;
  kind: GraphEdgeKind;
  source: string;
  target: string;
  /** Column names in order; empty when the relation is table-level. */
  sourceColumns: string[];
  targetColumns: string[];
  label?: string;
}

export interface GraphResponseDto extends CollectionScoped {
  nodes: GraphNodeDto[];
  edges: GraphEdgeDto[];
  /** Picked ids that do not exist in this collection (dropped tables, other connection's ids). */
  missingObjectIds: string[];
  /** True when expansion stopped at `maxNodes`; picked objects are always kept first. */
  truncated: boolean;
}

// ── GPTWEB-11: team overlay editing, relations, history, favorites ─────────────────────────────────────────────

/** Body of `PUT /overlays/objects/:oid`. `expectedVersion` null = create; omitted fields keep their value; "" clears. */
export interface ObjectOverlayWriteDto {
  expectedVersion: number | null;
  comment?: string;
  note?: string;
  tags?: string[];
  usageStatus?: "active" | "inactive" | "temporary";
}

/** Body of `PUT /overlays/columns/:colId`. */
export interface ColumnOverlayWriteDto {
  /** Owning table/view id; must contain the column in the latest collection. */
  objectId: string;
  expectedVersion: number | null;
  comment?: string;
  note?: string;
  /** Deprecated and ignored: confirm or clear through `POST /sensitive/decisions`. */
  personalInfo?: boolean;
  encrypted?: boolean;
}

export interface RelationDto {
  id: string;
  version: number;
  relationType: "virtual_fk" | "semantic";
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

/** Body of `POST /overlays/relations` (create) and `PUT /overlays/relations/:rid` (+ `expectedVersion`). */
export interface RelationWriteDto {
  relationType: "virtual_fk" | "semantic";
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
  expectedVersion?: number;
}

export interface RelationsResponse {
  relations: RelationDto[];
}

export interface HistoryEntryDto {
  id: string;
  targetType: "object" | "column" | "relation";
  targetKey: string;
  action: "create" | "update" | "delete";
  version: number;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  actor: { source: "user" | "collection" | "import"; userId?: string; displayName?: string };
  occurredAt: string;
}

export interface HistoryResponse {
  entries: HistoryEntryDto[];
  /** Pass as `before` to get older entries. */
  nextBefore?: string;
}

export interface FavoritesResponse {
  objectIds: string[];
}

export interface TagCountDto {
  tag: string;
  count: number;
}

export interface TagsResponse {
  tags: TagCountDto[];
}

/** `GET /overlays/objects?tag=`: objects carrying the tag, hydrated from the latest collection when present. */
export interface TaggedObjectsResponse extends CollectionScoped {
  tag: string;
  objects: ObjectSummaryDto[];
  /** Tagged ids not in the latest collection (dropped objects keep their overlay). */
  missingObjectIds: string[];
}

/** 409 body of an overlay/relation write that lost the optimistic-concurrency race (GPTWEB-11). `current` null = deleted meanwhile. */
export interface VersionConflictResponse<T = ObjectOverlayDto | ColumnOverlayDto | RelationDto> extends ApiError {
  code: "VERSION_CONFLICT";
  current: T | null;
}

// ── GPTWEB-37: admin screens (users, password, adapters) ───────────────────────────────────────────────────────

/** Minimal directory entry: what a connection admin needs to grant access. */
export interface UserLookupDto {
  id: string;
  login: string;
  displayName: string;
}

/** Full user record, system admins only. Never carries password material. */
export interface UserAdminDto extends UserLookupDto {
  isSystemAdmin: boolean;
  disabled: boolean;
  createdAt: string;
}

/** `GET /users?q=&limit=`: system admins get `UserAdminDto` rows (incl. disabled), connection admins `UserLookupDto` (active only). */
export interface UsersResponse {
  users: (UserLookupDto | UserAdminDto)[];
}

/** `POST /users` (system admin). */
export interface UserCreateDto {
  login: string;
  displayName: string;
  password: string;
  isSystemAdmin?: boolean;
}

/** `PATCH /users/:uid` (system admin). `password` = reset (revokes the user's sessions); disabling also revokes them. */
export interface UserUpdateDto {
  displayName?: string;
  disabled?: boolean;
  isSystemAdmin?: boolean;
  password?: string;
}

/** `POST /auth/password` (self). Other sessions of the user are revoked; the current one stays. */
export interface PasswordChangeDto {
  currentPassword: string;
  newPassword: string;
}

export interface AdapterInfoDto {
  id: string;
  displayName: string;
  defaultPort: number;
  /** Connection-form hints, e.g. Oracle service name vs database name. */
  databaseLabel: string;
  /**
   * What the adapter can do (GPTWEB-22). An unsupported object kind, DDL source or preview is a capability, not an error
   * and not an empty result: clients read it here instead of guessing from a 422 or an empty list.
   */
  capabilities: {
    objectKinds: SchemaObjectKind[];
    sourceKinds: SchemaObjectKind[];
    dataPreview: boolean;
    foreignKeys: boolean;
    indexes: boolean;
    /** Kinds whose outgoing dependencies are collected, per origin (GPTWEB-25). */
    dependencies: { catalog: SchemaObjectKind[]; parsed: SchemaObjectKind[] };
  };
}

/** `GET /adapters`: registered DB adapters for the connection form. */
export interface AdaptersResponse {
  adapters: AdapterInfoDto[];
}

// ── GPTWEB-18/19: embeddings and semantic search ───────────────────────────────────────────────────────────────

/** `GET /connections/:cid/semantic` (read) — whether semantic search is on for this connection and how far along. */
export interface SemanticStatusDto {
  /** Server has an embedding provider configured (e.g. an API key); false = feature unavailable everywhere. */
  available: boolean;
  /** An admin opted this connection in; nothing is sent to the provider before that. */
  enabled: boolean;
  /** Who/when opted in (null when disabled). */
  approvedBy: string | null;
  approvedAt: string | null;
  /** Active model, e.g. "openai:text-embedding-3-small@1536". */
  model: string | null;
  /** Provider host the metadata is sent to, shown in the opt-in notice (e.g. "api.openai.com"). */
  destination: string | null;
  /**
   * `failed` documents are retried with backoff up to 8 attempts; non-retryable failures (invalid request, dimension
   * mismatch) and the 8th failure are terminal until the content changes or an admin calls `POST /connections/:cid/semantic/retry`
   * (admin, returns this DTO; 409 when the feature is not enabled).
   */
  counts: { documents: number; ready: number; pending: number; failed: number; stale: number };
  /** Last failure code of the pipeline (e.g. AUTHENTICATION_FAILED, RATE_LIMITED), null when healthy. */
  lastError: string | null;
}

/** `PUT /connections/:cid/semantic` (admin): `{ enabled }`. Enabling records the approver; disabling deletes the connection's vectors. */
export interface SemanticToggleDto {
  enabled: boolean;
}

// ── GPTWEB-23: schema changes between two collections ──────────────────────────────────────────────────────────
// Only collected metadata is compared; team overlays (comments, tags, virtual FKs) are never part of a diff.

export type ChangeKind = "added" | "removed" | "changed";

/** One changed field: old → new, rendered as strings (null = absent). */
export interface FieldChangeDto {
  field: string;
  from: string | null;
  to: string | null;
}

export interface ColumnChangeDto {
  /** Column name (stable identity within the object). */
  name: string;
  change: ChangeKind;
  /** For `changed`: dataType, nullable, defaultValue, comment, ordinal. Empty for added/removed. */
  fields: FieldChangeDto[];
}

export interface KeyChangeDto {
  /** "primaryKey" | "foreignKey" | "index" */
  type: "primaryKey" | "foreignKey" | "index";
  /** Constraint / index name. */
  name: string;
  change: ChangeKind;
  /** Human-readable definition before/after (e.g. "(a, b) → public.t(id)", "UNIQUE (a)"). */
  from: string | null;
  to: string | null;
}

/** A changed object in the list view (counts only). */
export interface ObjectChangeSummaryDto {
  objectId: string;
  kind: SchemaObjectKind;
  schemaName: string;
  name: string;
  change: ChangeKind;
  /** Counts for `changed` objects; zero for added/removed. */
  columns: { added: number; removed: number; changed: number };
  keys: { added: number; removed: number; changed: number };
  /** Object-level fields that changed (e.g. comment, status, signature). */
  objectFields: string[];
}

export interface CollectionRefDto {
  id: string;
  finishedAt: string | null;
}

/** `GET /connections/:cid/changes?from=&to=&kind=&change=&cursor=&limit=` (read). Defaults: to = latest published, from = the published one before it. */
export interface SchemaChangesResponse {
  connectionId: string;
  from: CollectionRefDto;
  to: CollectionRefDto;
  summary: { added: number; removed: number; changed: number; unchanged: number };
  objects: ObjectChangeSummaryDto[];
  nextCursor?: string;
}

/** `GET /connections/:cid/changes/objects/:oid?from=&to=` (read): full detail for one object. */
export interface ObjectChangesResponse {
  connectionId: string;
  from: CollectionRefDto;
  to: CollectionRefDto;
  object: ObjectChangeSummaryDto;
  objectFields: FieldChangeDto[];
  columns: ColumnChangeDto[];
  keys: KeyChangeDto[];
  /** True when the object exists in the compared collections but nothing about it differs (everything above is empty). `object.change` is then meaningless. */
  unchanged?: boolean;
}

// ── GPTWEB-25: object dependencies ────────────────────────────────────────────────────────────────────────────

export interface DependencyItemDto {
  /** The other object (what this one uses, or what uses this one). */
  object: ObjectSummaryDto;
  origin: DependencyOrigin;
  /** 1 = direct; 2..3 = reached through that many dependency hops (usedBy only, when `depth` > 1). */
  depth: number;
  /** For depth > 1: id of the object one hop closer to the requested object. */
  viaObjectId?: string;
}

/** `GET /objects/:oid/dependencies?depth=1..3`. */
export interface ObjectDependenciesResponse extends CollectionScoped {
  objectId: string;
  /** Direct dependencies of this object (always depth 1), ordered by kind, schema, name. */
  uses: DependencyItemDto[];
  /** Objects that depend on this one, breadth-first up to `depth` (each object once, at its smallest depth). */
  usedBy: DependencyItemDto[];
  /** True when `usedBy` stopped at the item cap (500). */
  truncated: boolean;
  /**
   * What the connection's adapter collects. `collected` false = this collection has no dependency data at all
   * (collected before GPTWEB-25, or imported) — the web says "다시 수집하면 표시됩니다" instead of "없음".
   */
  support: { collected: boolean; catalogKinds: SchemaObjectKind[]; parsedKinds: SchemaObjectKind[] };
}

// ── GPTWEB-24: table definition export ───────────────────────────────────────────────────────────────────────

export type DefinitionExportFormat = "xlsx" | "md";

/**
 * Query of `GET /connections/:cid/export`. Scope: `objects` (comma list of object ids) wins over `schema`; neither
 * = whole connection. Response is the file itself (Content-Disposition attachment, UTF-8 filename*), not JSON.
 * Over `MAX_EXPORT_OBJECTS` objects or `MAX_EXPORT_COLUMNS` columns → 413 `EXPORT_TOO_LARGE` (narrow the scope).
 */
export interface DefinitionExportQuery {
  format: DefinitionExportFormat;
  schema?: string;
  objects?: string;
  /** Comma list of kinds to include; default every kind. Only tables/views get column detail. */
  kind?: string;
  collection?: string;
}

export const MAX_EXPORT_OBJECTS = 2000;
export const MAX_EXPORT_COLUMNS = 100000;

// ── GPTWEB-26: personal API tokens + MCP ─────────────────────────────────────────────────────────────────────

/** A personal access token as listed to its owner. The secret is never returned again after creation. */
export interface ApiTokenDto {
  id: string;
  name: string;
  /** First characters of the token (`gptdba_pat_ab12…`) so the owner can tell tokens apart. */
  prefix: string;
  /** Always ["read"] for now: metadata reads only — no row preview, no edits, no admin. */
  scopes: "read"[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

/** Body of `POST /me/tokens` (cookie session only; a token cannot mint tokens). */
export interface ApiTokenCreateDto {
  name: string;
  /** 1..365, default 90. */
  expiresInDays?: number;
}

/** Response of `POST /me/tokens`: the only time the raw token is shown. */
export interface ApiTokenCreatedDto {
  token: ApiTokenDto;
  secret: string;
}

export interface ApiTokenListResponse {
  tokens: ApiTokenDto[];
}

export const MAX_API_TOKENS_PER_USER = 20;
export const API_TOKEN_PREFIX = "gptdba_pat_";

// ── GPTWEB-38: passkeys (WebAuthn) ──────────────────────────────────────────────────────────────────────────

/** A registered passkey as shown to its owner or an admin. Public key and credential id are never returned. */
export interface PasskeyDto {
  id: string;
  name: string;
  /** "multiDevice" = synced passkey (phone/password manager); "singleDevice" = bound to one authenticator. */
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface PasskeyListResponse {
  passkeys: PasskeyDto[];
}

/**
 * Extra fields of `GET /auth/me` (GPTWEB-38). `passkeyEnrollmentRequired` = this session came from a password
 * login of a user with no passkey while `GPTDBA_REQUIRE_PASSKEY` is on: only passkey registration, `/auth/me` and
 * logout work until a passkey is registered.
 */
export interface AuthSessionInfo {
  authMethod: "password" | "passkey";
  passkeyEnrollmentRequired: boolean;
  passkeyCount: number;
}

/**
 * Routes. Options bodies/answers are the `@simplewebauthn` JSON types (PublicKeyCredentialCreationOptionsJSON /
 * RequestOptionsJSON, RegistrationResponseJSON / AuthenticationResponseJSON), passed through untouched.
 * - POST /auth/passkeys/register/options → options (session; enrollment session allowed)
 * - POST /auth/passkeys/register/verify { response, name? } → 201 PasskeyDto
 * - POST /auth/passkeys/login/options → options (public; discoverable, no allowCredentials)
 * - POST /auth/passkeys/login/verify { response } → same body as password login (sets the session cookie)
 * - GET /auth/passkeys → PasskeyListResponse;  PATCH /auth/passkeys/:id { name };  DELETE /auth/passkeys/:id (409 LAST_PASSKEY)
 * - GET /admin/users/:uid/passkeys → PasskeyListResponse;  DELETE /admin/users/:uid/passkeys (all; ends the user's sessions)
 * Password login of a user who has a passkey: 401 PASSKEY_REQUIRED (only after the password verified).
 * Any other /api route from an enrollment session: 403 PASSKEY_ENROLLMENT_REQUIRED.
 */
export const MAX_PASSKEYS_PER_USER = 10;
export interface PasskeyRenameDto {
  name: string;
}

// ── GPTWEB-27: comparison between environments (dev / stg / prod) ────────────────────────────────────────────

/** Base schema name ↔ target schema name. An empty list = compare schemas with the same name. */
export interface SchemaMappingDto {
  base: string;
  target: string;
}

/** A saved comparison. Visible to users who can read BOTH connections; editable by its creator or a system admin. */
export interface EnvComparisonDto {
  id: string;
  name: string;
  baseConnectionId: string;
  targetConnectionId: string;
  /** When non-empty, ONLY the mapped schemas are compared. */
  schemaMap: SchemaMappingDto[];
  /**
   * Defaults false: `includeComments` ignores collected object/column comments; `includeColumnOrder` ignores column
   * positions (a column added later in one environment would otherwise mark every following column as changed).
   */
  options: { includeComments: boolean; includeColumnOrder: boolean };
  createdBy: { id: string; displayName: string } | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** Body of POST /comparisons and PUT /comparisons/:id (`expectedVersion` on PUT; 409 VERSION_CONFLICT with `current`). */
export interface EnvComparisonWriteDto {
  name: string;
  baseConnectionId: string;
  targetConnectionId: string;
  schemaMap: SchemaMappingDto[];
  options?: { includeComments?: boolean; includeColumnOrder?: boolean };
  expectedVersion?: number;
}

export interface EnvComparisonListResponse {
  comparisons: EnvComparisonDto[];
}

/**
 * `GET /comparisons/:id/result?base=&target=&kind=&change=&cursor=&limit=` — `base`/`target` pick collections of
 * each connection (default latest published). Change kinds read from the base's point of view:
 * `added` = only in target, `removed` = only in base, `changed` = differs. Object ids/names are the BASE side's
 * for removed/changed objects and the TARGET side's for added ones; `schemaName` is shown as "base → target"
 * when the mapping renames it. Reuses the GPTWEB-23 DTO shapes.
 */
export interface EnvComparisonResultResponse {
  comparisonId: string;
  base: { connectionId: string; collection: CollectionRefDto };
  target: { connectionId: string; collection: CollectionRefDto };
  summary: { added: number; removed: number; changed: number; unchanged: number };
  objects: ObjectChangeSummaryDto[];
  nextCursor?: string;
}

/** `GET /comparisons/:id/result/objects/:oid?base=&target=` — `oid` as listed in the result. */
export interface EnvComparisonObjectResponse {
  comparisonId: string;
  object: ObjectChangeSummaryDto;
  objectFields: FieldChangeDto[];
  columns: ColumnChangeDto[];
  keys: KeyChangeDto[];
  unchanged?: boolean;
}
// Export: GET /comparisons/:id/export?format=xlsx|md&base=&target=&kind=&change= (file, like GPTWEB-24).

// ── GPTWEB-31: audit log ──────────────────────────────────────────────────────────────────────────────────

/** One audit record. Never contains passwords, tokens, secrets or row values — ids, names and field names only. */
export interface AuditEventDto {
  /** Monotonic (bigint as string). */
  id: string;
  at: string;
  /** e.g. "auth.login", "auth.login_failed", "object.view", "object.ddl", "object.preview", "overlay.update", "connection.update", "grants.replace", "user.update", "token.create", "export.definitions", "mcp.get_object". */
  action: string;
  /** "read" | "write" | "auth" | "admin" */
  category: "read" | "write" | "auth" | "admin";
  outcome: "success" | "denied" | "failure";
  actor: { userId: string | null; login: string | null; authMethod: "password" | "passkey" | "token" | "none"; tokenPrefix?: string };
  connectionId?: string;
  /** Object id, user id, comparison id, … — whatever the action is about. */
  target?: string;
  method: string;
  /** Route template, e.g. "/api/v1/connections/:cid/objects/:oid/ddl" (never the raw URL with query values). */
  route: string;
  status: number;
  ip?: string;
  userAgent?: string;
  /** Small, value-free extras: changed field names, export format, search query length, MCP tool name, … */
  details?: Record<string, string | number | boolean | string[]>;
}

/** `GET /admin/audit?user=&connection=&category=&action=&outcome=&from=&to=&cursor=&limit=` (system admin). Newest first. */
export interface AuditListResponse {
  events: AuditEventDto[];
  nextCursor?: string;
  /** Records older than this are purged (GPTDBA_AUDIT_RETENTION_DAYS). */
  retentionDays: number;
}

// ── GPTWEB-29: sensitive column detection ─────────────────────────────────────────────────────────────────

/** Fixed vocabulary; the web maps each to a Korean label. */
export type SensitiveCategory =
  | "resident_id" // 주민등록번호·외국인등록번호·SSN
  | "phone"
  | "email"
  | "bank_account"
  | "card_number"
  | "address"
  | "birth_date"
  | "passport"
  | "driver_license"
  | "person_name"
  | "credential" // 비밀번호·토큰·secret
  | "ip_address"
  | "location"
  | "other";

/** Metadata-only detection result for one column (never reads row data). */
export interface SensitiveCandidateDto {
  category: SensitiveCategory;
  confidence: "high" | "medium";
  /** Why: e.g. `name:jumin_no`, `comment:주민등록번호`. */
  reasons: string[];
}

/** Team decision stored in the column overlay (survives re-collection; overlay history records who/when). */
export interface SensitiveDecisionDto {
  status: "confirmed" | "dismissed";
  category: SensitiveCategory;
  decidedBy: { id: string; displayName: string } | null;
  decidedAt: string;
}

export interface SensitiveColumnDto {
  objectId: string;
  schemaName: string;
  objectName: string;
  objectKind: SchemaObjectKind;
  columnId: string;
  columnName: string;
  dataType: string;
  comment?: string;
  candidate?: SensitiveCandidateDto;
  decision?: SensitiveDecisionDto;
  /** Column overlay version for the decision write (null = no overlay yet). */
  overlayVersion: number | null;
}

/**
 * `GET /connections/:cid/sensitive?status=candidate|confirmed|dismissed|all&schema=&category=&cursor=&limit=` (read).
 * `candidate` = detected and undecided (default); `confirmed`/`dismissed` = decided (with or without a detection).
 */
export interface SensitiveColumnsResponse extends CollectionScoped {
  columns: SensitiveColumnDto[];
  summary: { candidates: number; confirmed: number; dismissed: number };
  nextCursor?: string;
}

/** `POST /connections/:cid/sensitive/decisions` (edit). Each item applies independently; conflicts are reported per item. */
export interface SensitiveDecisionsWriteDto {
  items: { objectId: string; columnId: string; decision: "confirm" | "dismiss" | "clear"; category?: SensitiveCategory; expectedVersion: number | null }[];
}

export interface SensitiveDecisionsResultDto {
  results: { columnId: string; ok: boolean; code?: string; overlayVersion?: number }[];
}
// Preview (GPTWEB-29): values of CONFIRMED sensitive columns are masked ("••••") unless the user has the connection
// `admin` level; PreviewResponse gains `maskedColumns: string[]`.

// ── GPTWEB-28: standard glossary (words / domains / terms) and naming rule checks ────────────────────────────

/** 표준 단어: one business word and its standard abbreviation used in physical names. */
export interface GlossaryWordDto {
  id: string;
  /** 한글명, e.g. "고객". Unique. */
  name: string;
  /** 영문 약어, upper case, e.g. "CUST". Unique. */
  abbreviation: string;
  englishName?: string;
  description?: string;
  /** Non-standard spellings that must be replaced by `abbreviation` (이음동의어/금칙어), upper case, e.g. ["CUS","CSTMR"]. */
  synonyms: string[];
  /** Class word (분류어: 번호, 명, 일자, 금액…) — the last word of a term; links to a default domain group. */
  isClassWord: boolean;
  version: number;
}

/** 표준 도메인: allowed physical type for a kind of value. */
export interface GlossaryDomainDto {
  id: string;
  /** e.g. "번호V20". Unique. */
  name: string;
  /** 도메인 그룹, e.g. "번호", "명", "일자", "금액". */
  group: string;
  /** Normalized type family: "varchar" | "char" | "numeric" | "integer" | "date" | "timestamp" | "text" | … */
  dataType: string;
  length?: number;
  scale?: number;
  description?: string;
  version: number;
}

/** 표준 용어: a business term = words in order, with its column name and domain. */
export interface GlossaryTermDto {
  id: string;
  /** 한글명, e.g. "고객번호". Unique. */
  name: string;
  /** Physical column name, upper case, words' abbreviations joined by "_", e.g. "CUST_NO". Unique. */
  columnName: string;
  wordIds: string[];
  domainId?: string;
  description?: string;
  version: number;
}

export interface GlossaryResponse {
  words: GlossaryWordDto[];
  domains: GlossaryDomainDto[];
  terms: GlossaryTermDto[];
  /** Bumps on any change; naming results are cached per (collection, glossaryVersion). */
  glossaryVersion: number;
}

/** `POST /glossary/import?mode=merge|replace&dryRun=true|false` (multipart file .csv or .xlsx; system admin). */
export interface GlossaryImportResultDto {
  dryRun: boolean;
  added: { words: number; domains: number; terms: number };
  updated: { words: number; domains: number; terms: number };
  removed: { words: number; domains: number; terms: number };
  /** Row-level problems; any error aborts a non-dry-run import. */
  errors: { sheet: "단어" | "도메인" | "용어"; row: number; message: string }[];
}

export type NamingRule =
  | "UNKNOWN_WORD" // a name token is not a standard abbreviation
  | "NON_STANDARD_WORD" // a token is a registered synonym → use the standard abbreviation
  | "DOMAIN_MISMATCH" // matches a standard term but its type/length differs from the term's domain
  | "UNREGISTERED_TERM"; // every token is standard but the combination is not a registered term

export interface NamingViolationDto {
  objectId: string;
  schemaName: string;
  objectName: string;
  columnId: string;
  columnName: string;
  dataType: string;
  rule: NamingRule;
  severity: "error" | "warning";
  /** Human-readable detail in Korean, e.g. `"CUS"는 비표준 단어입니다 → "CUST"(고객)`. */
  message: string;
  /** Machine-usable hint: standard abbreviation, expected domain, … */
  suggestion?: string;
  exception?: { reason: string; approvedBy: { id: string; displayName: string } | null; approvedAt: string };
}

/** `GET /connections/:cid/naming?status=open|excepted|all&rule=&severity=&schema=&cursor=&limit=` (read). */
export interface NamingViolationsResponse extends CollectionScoped {
  glossaryVersion: number;
  violations: NamingViolationDto[];
  summary: { columns: number; compliant: number; errors: number; warnings: number; excepted: number };
  nextCursor?: string;
}

/** `POST /connections/:cid/naming/exceptions` (connection admin): approve; `DELETE …/exceptions?columnId=&rule=` revokes. */
export interface NamingExceptionWriteDto {
  items: { columnId: string; rule: NamingRule; reason: string }[];
}

/** `GET /connections/:cid/naming/term-columns?term=<한글 용어 또는 단어>` (read): columns matching a standard term. */
export interface TermColumnsResponse extends CollectionScoped {
  /** The terms/words the query resolved to, e.g. 고객번호 → CUST_NO. */
  resolved: { kind: "term" | "word"; name: string; physical: string }[];
  columns: { objectId: string; schemaName: string; objectName: string; columnId: string; columnName: string; dataType: string }[];
}
// Glossary CRUD (system admin writes, any signed-in user reads): GET /glossary; POST/PUT/DELETE /glossary/{words|domains|terms}[/:id]
// with expectedVersion (409 VERSION_CONFLICT with current); GET /glossary/template.xlsx; GET /glossary/export?format=xlsx|csv.
// Search (GPTWEB-9): a query matching a term/word name also searches its physical name; SearchResponseDto gains
// `expandedFrom?: { query: string; physical: string[] }`.

// GPTWEB-28 write bodies (system admin). `expectedVersion` is required on PUT and optional on DELETE (query parameter).
export interface GlossaryWordWriteDto {
  name: string;
  abbreviation: string;
  englishName?: string;
  description?: string;
  synonyms?: string[];
  isClassWord?: boolean;
  expectedVersion?: number;
}
export interface GlossaryDomainWriteDto {
  name: string;
  group?: string;
  /** A database type name ("varchar2", "number") or a family; stored as the normalized family. */
  dataType: string;
  length?: number;
  scale?: number;
  description?: string;
  expectedVersion?: number;
}
export interface GlossaryTermWriteDto {
  name: string;
  /** Optional: derived from the words' abbreviations when omitted; when given it must equal them joined by "_". */
  columnName?: string;
  wordIds: string[];
  domainId?: string | null;
  description?: string;
  expectedVersion?: number;
}

/** `POST /connections/:cid/naming/exceptions` answer: what was stored, in request order. */
export interface NamingExceptionResultDto {
  items: { columnId: string; rule: NamingRule; exception: NonNullable<NamingViolationDto["exception"]> }[];
}

/**
 * Every audit action the HTTP rules can record (GPTWEB-31). MCP tool calls are recorded as `mcp.<tool>` in addition.
 * The server's rule table and the web's label map are typed against this list, so a new action without a Korean
 * label (or a typo) fails the type check.
 */
export const AUDIT_ACTIONS = [
  "unclassified",
  "audit.export",
  "audit.view",
  "auth.login_failed",
  "auth.login",
  "auth.logout",
  "auth.passkey_login_failed",
  "auth.passkey_login",
  "auth.password_change",
  "classification.decide",
  "classification.pause",
  "classification.request",
  "classification.resume",
  "classification.retry",
  "classification.settings",
  "collection.cancel",
  "collection.pin",
  "collection.start",
  "collection.unpin",
  "comparison.create",
  "comparison.delete",
  "comparison.export",
  "comparison.object",
  "comparison.result",
  "comparison.update",
  "connection.archive",
  "connection.create",
  "connection.delete",
  "connection.test",
  "connection.update",
  "connection.view",
  "diagram.create",
  "diagram.delete",
  "diagram.graph",
  "diagram.layout",
  "diagram.update",
  "evidence.extract",
  "exclusions.update",
  "export.definitions",
  "favorite.add",
  "favorite.remove",
  "glossary.domain.create",
  "glossary.domain.delete",
  "glossary.domain.update",
  "glossary.export",
  "glossary.import",
  "glossary.term.create",
  "glossary.term.delete",
  "glossary.term.update",
  "glossary.word.create",
  "glossary.word.delete",
  "glossary.word.update",
  "grants.replace",
  "grants.view",
  "graph.view",
  "naming.exception_approve",
  "naming.exception_revoke",
  "naming.term_columns",
  "object.ddl",
  "object.dependencies",
  "object.preview",
  "object.view",
  "overlay.column.delete",
  "overlay.column.update",
  "overlay.object.delete",
  "overlay.object.update",
  "passkey.admin_reset",
  "passkey.admin_view",
  "passkey.register",
  "passkey.remove",
  "passkey.rename",
  "relation.create",
  "relation.delete",
  "relation.update",
  "schema.changes",
  "schema.object_changes",
  "search.query",
  "semantic.retry",
  "semantic.update",
  "sensitive.decide",
  "token.create",
  "token.revoke",
  "user.create",
  "user.update",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

// ── GPTWEB-32: source / dependency evidence for later classification ─────────

/** What the extraction could say about an object's source (docs/decisions/gptweb-32-source-evidence.md §2). */
export type EvidenceStatus = "complete" | "partial" | "truncated" | "no_source" | "unsupported" | "permission_denied" | "failed";
export const EVIDENCE_STATUSES: readonly EvidenceStatus[] = ["complete", "partial", "truncated", "no_source", "unsupported", "permission_denied", "failed"];

export interface EvidenceReferenceDto {
  objectId: string;
  /** `catalog` = the database's own dependency record; `parsed` = found by scanning the source text. */
  origin: "catalog" | "parsed";
  /** True for a parsed mention not confirmed by the catalog. */
  estimated: boolean;
  /** 1-based lines where the source mentions it (at most 5; empty for a catalog-only reference). */
  lines: number[];
}

export type EvidenceStatementKind = "select" | "insert" | "update" | "delete" | "merge" | "call" | "other";

export interface EvidenceStatementDto {
  kind: EvidenceStatementKind;
  line: number;
  /** Redacted start of the statement (string literals, secrets and personal data removed). */
  snippet: string;
  objectIds: string[];
}

export interface EvidenceUnitDto {
  /** The object's name, or the routine name inside a package. */
  name: string;
  startLine: number;
  endLine: number;
  references: EvidenceReferenceDto[];
  statements: EvidenceStatementDto[];
  comments: { line: number; text: string }[];
  /** Lines with dynamic SQL; names inside the dynamic text are not counted as references. */
  dynamicSqlLines: number[];
  /** A statement / comment / line limit cut this unit short. */
  truncated: boolean;
}

export interface SourceEvidenceDto {
  objectId: string;
  extractorVersion: number;
  /** sha256 (hex) of the source text the evidence was made from. Absent when there was no source. */
  sourceHash?: string;
  sourceBytes?: number;
  status: EvidenceStatus;
  /** Stable code (for example `PERMISSION_DENIED`, `TIMEOUT`) when the status is `permission_denied` or `failed`. */
  errorCode?: string;
  references: EvidenceReferenceDto[];
  units: EvidenceUnitDto[];
  /** How many literals and sensitive patterns were removed from the stored text. */
  redactions: number;
}

export interface SourceEvidenceResponse {
  /** Absent until evidence was extracted for the object. */
  evidence?: SourceEvidenceDto;
  /** The evidence is from an older collection or an older extractor version. */
  stale: boolean;
  extractedAt?: string;
  collectionId?: string;
}

// ── GPTWEB-33: staged AI business classification and tag recommendation ─────────

export type ClassificationStage = 1 | 2 | 3;
export const CLASSIFICATION_STAGES: readonly ClassificationStage[] = [1, 2, 3];

export type ClassificationRole = "master" | "transaction" | "history" | "code" | "mapping" | "log" | "config" | "staging" | "report" | "other";
export const CLASSIFICATION_ROLES: readonly ClassificationRole[] = ["master", "transaction", "history", "code", "mapping", "log", "config", "staging", "report", "other"];

/** `pending` = waiting (no result yet), `failed` = the provider failed (only its code is kept). */
export type ClassificationStatus = "pending" | "recommended" | "needs_review" | "unclassified" | "failed";
export const CLASSIFICATION_STATUSES: readonly ClassificationStatus[] = ["pending", "recommended", "needs_review", "unclassified", "failed"];

export type ClassificationDecision = "accepted" | "modified" | "rejected";
export const CLASSIFICATION_DECISIONS: readonly ClassificationDecision[] = ["accepted", "modified", "rejected"];

/** What a person confirmed (or what the model recommended): the part that can become overlay tags / description. */
export interface ClassificationValuesDto {
  business: string | null;
  role: ClassificationRole | null;
  tags: string[];
  summary: string;
}

export interface ClassificationUsageDto {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface ClassificationRecommendationDto extends ClassificationValuesDto {
  status: ClassificationStatus;
  /** Stage of the last analysis (1 metadata, 2 + dependencies and evidence, 3 + sanitized source). */
  stage: ClassificationStage;
  confidence: number | null;
  /** Input items the model named as its basis, e.g. `column:CUST_NO`, `ref:<objectId>`, `stmt:<unit>#<n>`. */
  evidence: string[];
  model: string;
  promptVersion: string;
  classifiedAt: string | null;
  errorCode: string | null;
  /** A re-analysis at this stage is waiting for the worker. */
  requestedStage: ClassificationStage | null;
  /** GPTWEB-34: the last analysis or enrichment was not sent because of a limit (`OBJECT_TOO_LARGE`, `RUN_*`, `DAILY_BUDGET`...). */
  holdReason: string | null;
}

export interface ClassificationDecisionDto {
  decision: ClassificationDecision;
  /** The values that were applied to the overlay; null for a rejection. */
  values: ClassificationValuesDto | null;
  decidedBy: string | null;
  decidedAt: string;
}

export interface ObjectClassificationDto {
  connectionId: string;
  objectId: string;
  /** The feature is currently on for the connection. Off: stored recommendations are still shown, marked "off". */
  enabled: boolean;
  recommendation?: ClassificationRecommendationDto;
  decision?: ClassificationDecisionDto;
  /** A recommendation computed after the decision, from different input. */
  hasNewerRecommendation: boolean;
  /** GPTWEB-34: a stored recommendation exists but came from a stage above what the connection allows now; it is not shown. */
  withheld?: true;
  /** Optimistic-lock version for the decision (0 = nothing stored yet). */
  version: number;
}

export interface ClassificationListItemDto extends ObjectClassificationDto {
  object: { name: string; kind: SchemaObjectKind; schemaId: string; schemaName: string };
}

export interface ClassificationListResponse {
  connectionId: string;
  items: ClassificationListItemDto[];
  nextCursor?: string;
}

export interface ClassificationCountsDto {
  /** Objects of the latest collection that can be classified. */
  eligible: number;
  pending: number;
  recommended: number;
  needsReview: number;
  unclassified: number;
  failed: number;
  accepted: number;
  modified: number;
  rejected: number;
  /** Rows with a waiting re-analysis request. */
  requested: number;
}

export interface ClassificationSettingsDto {
  /** The server has a provider (key set and not switched off). */
  available: boolean;
  enabled: boolean;
  maxStage: ClassificationStage;
  /** Highest stage the server allows (`GPTDBA_AI_MAX_STAGE`). */
  serverMaxStage: ClassificationStage;
  approvedBy: string | null;
  approvedAt: string | null;
  model: string | null;
  destination: string | null;
  promptVersion: string;
  counts: ClassificationCountsDto;
  lastError: string | null;
  /** GPTWEB-34: an admin paused the work; nothing is sent until resumed. */
  paused: boolean;
  /** Objects waiting because a limit held them (token cap, budget). */
  held: number;
  /** The latest limit that stopped or held work, and when. */
  lastHold: { reason: string; at: string } | null;
}

/** GPTWEB-34: configured limits (null = unlimited). */
export interface ClassificationLimitsDto {
  objectMaxInputTokens: number | null;
  objectMaxOutputTokens: number | null;
  runMaxInputTokens: number | null;
  runMaxOutputTokens: number | null;
  runMaxEnrichments: number | null;
  dailyMaxTokens: number | null;
  serverDailyMaxTokens: number | null;
  maxRequestsPerMinute: number | null;
}

/**
 * Provider-reported actual tokens, kept apart from the pre-request estimate. `cacheHits` are objects whose identical
 * input skipped the request; `avoidedEstimatedInputTokens` is what they would have sent (an estimate).
 */
export interface ClassificationUsageTotalsDto {
  requests: number;
  failed: number;
  cacheHits: number;
  /** cacheHits / (requests + cacheHits); null when neither happened. */
  cacheHitRate: number | null;
  estimatedInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  avoidedEstimatedInputTokens: number;
  /** In `pricing.currency`; null without configured unit prices. */
  cost: number | null;
}

export interface ClassificationUsageSummaryDto {
  connectionId: string;
  /** UTC dates, inclusive. */
  from: string;
  to: string;
  pricing: { configured: boolean; currency: string | null };
  totals: ClassificationUsageTotalsDto;
  today: ClassificationUsageTotalsDto;
  daily: (ClassificationUsageTotalsDto & { day: string })[];
  byModel: (ClassificationUsageTotalsDto & { model: string })[];
  held: { reason: string; count: number; lastAt: string }[];
  limits: ClassificationLimitsDto;
}

export interface ClassificationSettingsWriteDto {
  enabled: boolean;
  /** Keeps the stored value when absent (default 1 for a connection never configured). */
  maxStage?: ClassificationStage;
}

export interface ClassificationRequestDto {
  stage: ClassificationStage;
}

export interface ClassificationDecisionWriteDto {
  decision: ClassificationDecision;
  /** Required for `modified`; ignored for `rejected`; `accepted` applies the stored recommendation. */
  values?: ClassificationValuesDto;
  /** Also store the summary as the team description when that is empty. */
  applySummary?: boolean;
  expectedVersion: number;
}

export interface ClassificationListQuery {
  status?: ClassificationStatus;
  business?: string;
  role?: ClassificationRole;
  /** `none` = no decision yet. */
  decision?: ClassificationDecision | "none";
  cursor?: string;
  limit?: number;
}

/** Korean role labels used in tags (`역할:거래`) and screens. */
export const CLASSIFICATION_ROLE_LABELS: Record<ClassificationRole, string> = {
  master: "기준정보",
  transaction: "거래",
  history: "이력",
  code: "코드",
  mapping: "매핑",
  log: "로그",
  config: "설정",
  staging: "임시/작업",
  report: "집계",
  other: "기타",
};
