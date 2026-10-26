import type { SourceEvidenceResponse } from "@gptdba/core";
import type { DiagramDefinition, DiagramLayout, LayoutPatch } from "@gptdba/core";
import type { DiagramDto, DiagramListResponse, GraphQueryDto, GraphResponseDto } from "@gptdba/core";
import type { CollectionListResponse, ColumnsResponse, DdlResponse, IndexesResponse, KeysResponse, ObjectDetailResponse, ObjectsResponse, SchemasResponse, SearchResponseDto, StartCollectionResponse } from "@gptdba/core";
import type { ColumnOverlayDto, ColumnOverlayWriteDto, FavoritesResponse, HistoryResponse, ObjectOverlayDto, ObjectOverlayWriteDto, RelationDto, RelationsResponse, RelationWriteDto, TaggedObjectsResponse, TagsResponse } from "@gptdba/core";
import type { ObjectChangesResponse, SchemaChangesResponse } from "@gptdba/core";
import type { EnvComparisonDto, EnvComparisonListResponse, EnvComparisonObjectResponse, EnvComparisonResultResponse, EnvComparisonWriteDto } from "@gptdba/core";
import type { ObjectDependenciesResponse } from "@gptdba/core";
import type { SemanticStatusDto, SemanticToggleDto } from "@gptdba/core";
import type { ClassificationDecisionWriteDto, ClassificationListResponse, ClassificationRequestDto, ClassificationSettingsDto, ClassificationSettingsWriteDto, ClassificationUsageSummaryDto, ObjectClassificationDto } from "@gptdba/core";
import type { AdaptersResponse, ConnectionTestResponse, ExclusionRulesResponse, PasswordChangeDto, UserAdminDto, UserCreateDto, UserUpdateDto, UsersResponse } from "@gptdba/core";
import type { ApiTokenCreateDto, ApiTokenCreatedDto, ApiTokenListResponse } from "@gptdba/core";
import type { AuditListResponse } from "@gptdba/core";
import type { PreviewResponse, SensitiveDecisionsResultDto, SensitiveDecisionsWriteDto } from "@gptdba/core";
import type { SensitiveColumnsResponse } from "./sensitiveTypes";
import type { GlossaryImportResultDto, GlossaryResponse, NamingExceptionWriteDto, NamingViolationsResponse, TermColumnsResponse } from "@gptdba/core";
import type { PasskeyDto, PasskeyListResponse } from "@gptdba/core";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/browser";
import type { Http } from "./http";

const enc = encodeURIComponent;
const API = "/api/v1";

function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${enc(String(v))}`);
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

export interface AuditFilters {
  user?: string;
  connection?: string;
  category?: string;
  action?: string;
  outcome?: string;
  from?: string;
  to?: string;
}

export type GlossaryKind = "words" | "domains" | "terms";

export interface NamingFilters {
  status?: "open" | "excepted" | "all";
  rule?: string;
  severity?: string;
  schema?: string;
}

/** `GET /search` response with the GPTWEB-28 term expansion note. */
export type SearchResponseWithExpansion = SearchResponseDto & { expandedFrom?: { query: string; physical: string[] } };

const base = (cid: string) => `${API}/connections/${enc(cid)}`;

export const paths = {
  audit: (f: AuditFilters & { cursor?: string; limit?: number } = {}) => `${API}/admin/audit${query({ ...f })}`,
  auditExport: (f: AuditFilters = {}) => `${API}/admin/audit/export${query({ ...f })}`,
  me: () => `${API}/auth/me`,
  login: () => `${API}/auth/login`,
  logout: () => `${API}/auth/logout`,
  connections: () => `${API}/connections`,
  connection: (cid: string) => base(cid),
  collections: (cid: string, opts: { limit?: number; cursor?: string } = {}) => `${base(cid)}/collections${query(opts)}`,
  schemas: (cid: string, collection?: string) => `${base(cid)}/schemas${query({ collection })}`,
  objects: (cid: string, opts: { schema?: string; kind?: string; cursor?: string; limit?: number; collection?: string } = {}) =>
    `${base(cid)}/objects${query({ schema: opts.schema, kind: opts.kind, cursor: opts.cursor, limit: opts.limit, collection: opts.collection })}`,
  object: (cid: string, oid: string, collection?: string) => `${base(cid)}/objects/${enc(oid)}${query({ collection })}`,
  columns: (cid: string, oid: string, collection?: string) => `${base(cid)}/objects/${enc(oid)}/columns${query({ collection })}`,
  keys: (cid: string, oid: string, collection?: string) => `${base(cid)}/objects/${enc(oid)}/keys${query({ collection })}`,
  indexes: (cid: string, oid: string, collection?: string) => `${base(cid)}/objects/${enc(oid)}/indexes${query({ collection })}`,
  ddl: (cid: string, oid: string, collection?: string) => `${base(cid)}/objects/${enc(oid)}/ddl${query({ collection })}`,
  /** Search always covers the latest collection; there is no `collection` parameter. */
  search: (cid: string, opts: { q: string; kind?: string; schema?: string; limit?: number; cursor?: string; semantic?: "0" }) =>
    `${base(cid)}/search${query({ q: opts.q, kind: opts.kind, semantic: opts.semantic, schema: opts.schema, limit: opts.limit, cursor: opts.cursor })}`,
  graph: (cid: string, collection?: string) => `${base(cid)}/graph${query({ collection })}`,
  diagrams: (cid: string, scope?: string) => `${base(cid)}/diagrams${query({ scope })}`,
  diagram: (cid: string, did: string) => `${base(cid)}/diagrams/${enc(did)}`,
  diagramLayout: (cid: string, did: string) => `${base(cid)}/diagrams/${enc(did)}/layout`,
  diagramGraph: (cid: string, did: string, collection?: string) => `${base(cid)}/diagrams/${enc(did)}/graph${query({ collection })}`,
  // GPTWEB-11: team overlay (latest data, no `collection`)
  objectOverlay: (cid: string, oid: string, expectedVersion?: number) => `${base(cid)}/overlays/objects/${enc(oid)}${query({ expectedVersion })}`,
  columnOverlay: (cid: string, colId: string, expectedVersion?: number) => `${base(cid)}/overlays/columns/${enc(colId)}${query({ expectedVersion })}`,
  relations: (cid: string, objectId?: string) => `${base(cid)}/overlays/relations${query({ objectId })}`,
  relation: (cid: string, rid: string, expectedVersion?: number) => `${base(cid)}/overlays/relations/${enc(rid)}${query({ expectedVersion })}`,
  history: (cid: string, opts: { objectId: string; limit?: number; before?: string }) =>
    `${base(cid)}/overlays/history${query({ objectId: opts.objectId, limit: opts.limit, before: opts.before })}`,
  tags: (cid: string) => `${base(cid)}/overlays/tags`,
  taggedObjects: (cid: string, tag: string) => `${base(cid)}/overlays/objects${query({ tag })}`,
  favorites: (cid: string) => `${base(cid)}/favorites`,
  favorite: (cid: string, oid: string) => `${base(cid)}/favorites/${enc(oid)}`,
  // GPTWEB-37: admin
  adapters: () => `${API}/adapters`,
  users: (opts: { q?: string; limit?: number } = {}) => `${API}/users${query(opts)}`,
  user: (uid: string) => `${API}/users/${enc(uid)}`,
  password: () => `${API}/auth/password`,
  // GPTWEB-26: personal API tokens
  myTokens: () => `${API}/me/tokens`,
  myToken: (id: string) => `${API}/me/tokens/${enc(id)}`,
  // GPTWEB-38: passkeys
  passkeys: () => `${API}/auth/passkeys`,
  passkey: (id: string) => `${API}/auth/passkeys/${enc(id)}`,
  passkeyRegisterOptions: () => `${API}/auth/passkeys/register/options`,
  passkeyRegisterVerify: () => `${API}/auth/passkeys/register/verify`,
  passkeyLoginOptions: () => `${API}/auth/passkeys/login/options`,
  passkeyLoginVerify: () => `${API}/auth/passkeys/login/verify`,
  userPasskeys: (uid: string) => `${API}/admin/users/${enc(uid)}/passkeys`,
  connectionList: (includeArchived: boolean) => `${API}/connections${includeArchived ? "?includeArchived=true" : ""}`,
  hardDelete: (cid: string) => `${base(cid)}?hard=true`,
  test: (cid: string) => `${base(cid)}/test`,
  testDraft: () => `${API}/connections/test`,
  exclusions: (cid: string) => `${base(cid)}/exclusions`,
  permissions: (cid: string) => `${base(cid)}/permissions`,
  semantic: (cid: string) => `${base(cid)}/semantic`,
  semanticRetry: (cid: string) => `${base(cid)}/semantic/retry`,
  // GPTWEB-33: AI classification
  classification: (cid: string) => `${base(cid)}/classification`,
  classificationRetry: (cid: string) => `${base(cid)}/classification/retry`,
  // GPTWEB-34: pause / resume and the usage summary
  classificationPause: (cid: string) => `${base(cid)}/classification/pause`,
  classificationResume: (cid: string) => `${base(cid)}/classification/resume`,
  classificationUsage: (cid: string, days?: number) => `${base(cid)}/classification/usage${query({ days })}`,
  classifications: (cid: string, opts: { status?: string; business?: string; role?: string; decision?: string; cursor?: string; limit?: number } = {}) =>
    `${base(cid)}/classifications${query({ status: opts.status, business: opts.business, role: opts.role, decision: opts.decision, cursor: opts.cursor, limit: opts.limit })}`,
  objectClassification: (cid: string, oid: string) => `${base(cid)}/objects/${enc(oid)}/classification`,
  objectClassificationDecision: (cid: string, oid: string) => `${base(cid)}/objects/${enc(oid)}/classification/decision`,
  // GPTWEB-23: schema changes between two collections
  changes: (cid: string, opts: { from?: string; to?: string; kind?: string; change?: string; cursor?: string; limit?: number } = {}) =>
    `${base(cid)}/changes${query({ from: opts.from, to: opts.to, kind: opts.kind, change: opts.change, cursor: opts.cursor, limit: opts.limit })}`,
  // GPTWEB-25: what an object uses and what uses it
  dependencies: (cid: string, oid: string, opts: { depth?: number; collection?: string } = {}) => `${base(cid)}/objects/${enc(oid)}/dependencies${query({ depth: opts.depth, collection: opts.collection })}`,
  objectChanges: (cid: string, oid: string, opts: { from?: string; to?: string } = {}) => `${base(cid)}/changes/objects/${enc(oid)}${query({ from: opts.from, to: opts.to })}`,
  // GPTWEB-32: source evidence
  evidence: (cid: string, oid: string) => `${base(cid)}/objects/${enc(oid)}/evidence`,
  // GPTWEB-29: sensitive column candidates and decisions; GPTWEB-5: row preview
  sensitive: (cid: string, opts: { status?: string; schema?: string; category?: string; cursor?: string; limit?: number } = {}) =>
    `${base(cid)}/sensitive${query({ status: opts.status, schema: opts.schema, category: opts.category, cursor: opts.cursor, limit: opts.limit })}`,
  sensitiveDecisions: (cid: string) => `${base(cid)}/sensitive/decisions`,
  preview: (cid: string, oid: string, opts: { collection?: string; limit?: number } = {}) => `${base(cid)}/objects/${enc(oid)}/preview${query({ collection: opts.collection, limit: opts.limit })}`,
  // GPTWEB-28: glossary and naming rules
  glossary: () => `${API}/glossary`,
  glossaryItem: (kind: GlossaryKind, id?: string, expectedVersion?: number) => `${API}/glossary/${kind}${id ? `/${enc(id)}` : ""}${query({ expectedVersion })}`,
  glossaryImport: (o: { mode: "merge" | "replace"; dryRun: boolean; kind?: GlossaryKind }) => `${API}/glossary/import${query({ mode: o.mode, dryRun: String(o.dryRun), kind: o.kind })}`,
  glossaryTemplate: () => `${API}/glossary/template.xlsx`,
  glossaryExport: (format: "xlsx" | "csv") => `${API}/glossary/export${query({ format })}`,
  naming: (cid: string, o: NamingFilters & { cursor?: string; limit?: number } = {}) => `${base(cid)}/naming${query({ status: o.status, rule: o.rule, severity: o.severity, schema: o.schema, cursor: o.cursor, limit: o.limit })}`,
  namingExceptions: (cid: string, o?: { columnId: string; rule: string }) => `${base(cid)}/naming/exceptions${o ? query({ columnId: o.columnId, rule: o.rule }) : ""}`,
  termColumns: (cid: string, term: string) => `${base(cid)}/naming/term-columns${query({ term })}`,
  // GPTWEB-27: comparison between environments
  comparisons: () => `${API}/comparisons`,
  comparison: (id: string) => `${API}/comparisons/${enc(id)}`,
  comparisonResult: (id: string, opts: { base?: string; target?: string; kind?: string; change?: string; cursor?: string; limit?: number } = {}) =>
    `${API}/comparisons/${enc(id)}/result${query({ base: opts.base, target: opts.target, kind: opts.kind, change: opts.change, cursor: opts.cursor, limit: opts.limit })}`,
  comparisonObject: (id: string, oid: string, opts: { base?: string; target?: string } = {}) => `${API}/comparisons/${enc(id)}/result/objects/${enc(oid)}${query({ base: opts.base, target: opts.target })}`,
};

/** Fields the web uses from `/auth/me` and `/connections`; the server sends more. */
export interface MeResponse {
  user: { id: string; login: string; displayName: string; isSystemAdmin: boolean };
  connections: { connectionId: string; level: string; canPreview: boolean }[];
  /** GPTWEB-38; absent from older servers = false. */
  passkeyEnrollmentRequired?: boolean;
  passkeyCount?: number;
  /** GPTWEB-14: the server-wide row-preview switch; absent from older servers = on. */
  previewEnabled?: boolean;
  authMethod?: "password" | "passkey";
}

export interface ConnectionDto {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  hasPassword: boolean;
  options?: Record<string, unknown>;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionWriteBody {
  name: string;
  adapterId: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  options?: Record<string, unknown>;
  /** Write-only. `null` clears the stored password (PATCH only). */
  password?: string | null;
}

export interface GrantRow {
  userId: string;
  login: string | null;
  displayName: string | null;
  level: string;
  canPreview: boolean;
  grantedBy: string | null;
  grantedAt: string;
}

export interface GrantWrite {
  userId: string;
  level: string;
  canPreview: boolean;
}

export type Api = ReturnType<typeof createApi>;

export function createApi(http: Http) {
  return {
    me: () => http.get<MeResponse>(paths.me()),
    login: (login: string, password: string) => http.post<{ user: MeResponse["user"] }>(paths.login(), { login, password }),
    logout: () => http.post<void>(paths.logout()),
    connections: () => http.get<{ connections: ConnectionDto[] }>(paths.connections()),
    connection: (cid: string) => http.get<ConnectionDto>(paths.connection(cid)),
    collections: (cid: string, opts?: { limit?: number; cursor?: string }) => http.get<CollectionListResponse>(paths.collections(cid, opts)),
    startCollection: (cid: string) => http.post<StartCollectionResponse>(paths.collections(cid)),
    schemas: (cid: string, collection?: string) => http.get<SchemasResponse>(paths.schemas(cid, collection)),
    objects: (cid: string, opts?: Parameters<typeof paths.objects>[1]) => http.get<ObjectsResponse>(paths.objects(cid, opts)),
    object: (cid: string, oid: string, collection?: string) => http.get<ObjectDetailResponse>(paths.object(cid, oid, collection)),
    columns: (cid: string, oid: string, collection?: string) => http.get<ColumnsResponse>(paths.columns(cid, oid, collection)),
    keys: (cid: string, oid: string, collection?: string) => http.get<KeysResponse>(paths.keys(cid, oid, collection)),
    indexes: (cid: string, oid: string, collection?: string) => http.get<IndexesResponse>(paths.indexes(cid, oid, collection)),
    ddl: (cid: string, oid: string, collection?: string) => http.get<DdlResponse>(paths.ddl(cid, oid, collection)),
    search: (cid: string, opts: Parameters<typeof paths.search>[1]) => http.get<SearchResponseWithExpansion>(paths.search(cid, opts)),
    graph: (cid: string, body: GraphQueryDto, collection?: string) => http.post<GraphResponseDto>(paths.graph(cid, collection), body),
    diagrams: (cid: string, scope: "own" | "shared" | "all") => http.get<DiagramListResponse>(paths.diagrams(cid, scope)),
    diagram: (cid: string, did: string) => http.get<DiagramDto>(paths.diagram(cid, did)),
    createDiagram: (cid: string, body: Partial<DiagramDefinition> & { name: string }) => http.post<DiagramDto>(paths.diagrams(cid), body),
    updateDiagram: (cid: string, did: string, body: { patch: Partial<DiagramDefinition>; expectedVersion: number }) => http.put<DiagramDto>(paths.diagram(cid, did), body),
    patchLayout: (cid: string, did: string, patch: LayoutPatch) => http.patch<DiagramLayout | undefined>(paths.diagramLayout(cid, did), patch),
    deleteDiagram: (cid: string, did: string) => http.delete<void>(paths.diagram(cid, did)),
    diagramGraph: (cid: string, did: string, collection?: string) => http.get<GraphResponseDto>(paths.diagramGraph(cid, did, collection)),
    putObjectOverlay: (cid: string, oid: string, body: ObjectOverlayWriteDto) => http.put<{ overlay: ObjectOverlayDto }>(paths.objectOverlay(cid, oid), body),
    deleteObjectOverlay: (cid: string, oid: string, expectedVersion: number) => http.delete<void>(paths.objectOverlay(cid, oid, expectedVersion)),
    putColumnOverlay: (cid: string, colId: string, body: ColumnOverlayWriteDto) => http.put<{ overlay: ColumnOverlayDto }>(paths.columnOverlay(cid, colId), body),
    relations: (cid: string, objectId?: string) => http.get<RelationsResponse>(paths.relations(cid, objectId)),
    createRelation: (cid: string, body: RelationWriteDto) => http.post<RelationDto>(paths.relations(cid), body),
    updateRelation: (cid: string, rid: string, body: RelationWriteDto) => http.put<RelationDto>(paths.relation(cid, rid), body),
    deleteRelation: (cid: string, rid: string, expectedVersion: number) => http.delete<void>(paths.relation(cid, rid, expectedVersion)),
    history: (cid: string, opts: Parameters<typeof paths.history>[1]) => http.get<HistoryResponse>(paths.history(cid, opts)),
    tags: (cid: string) => http.get<TagsResponse>(paths.tags(cid)),
    taggedObjects: (cid: string, tag: string) => http.get<TaggedObjectsResponse>(paths.taggedObjects(cid, tag)),
    favorites: (cid: string) => http.get<FavoritesResponse>(paths.favorites(cid)),
    addFavorite: (cid: string, oid: string) => http.put<void>(paths.favorite(cid, oid)),
    removeFavorite: (cid: string, oid: string) => http.delete<void>(paths.favorite(cid, oid)),
    adapters: () => http.get<AdaptersResponse>(paths.adapters()),
    connectionList: (includeArchived: boolean) => http.get<{ connections: ConnectionDto[] }>(paths.connectionList(includeArchived)),
    createConnection: (body: ConnectionWriteBody) => http.post<ConnectionDto>(paths.connections(), body),
    updateConnection: (cid: string, body: Partial<ConnectionWriteBody>) => http.patch<ConnectionDto>(paths.connection(cid), body),
    archiveConnection: (cid: string) => http.delete<ConnectionDto>(paths.connection(cid)),
    deleteConnection: (cid: string) => http.delete<void>(paths.hardDelete(cid)),
    testConnection: (cid: string) => http.post<ConnectionTestResponse>(paths.test(cid)),
    testDraftConnection: (body: Omit<ConnectionWriteBody, "name">) => http.post<ConnectionTestResponse>(paths.testDraft(), body),
    exclusions: (cid: string) => http.get<ExclusionRulesResponse>(paths.exclusions(cid)),
    putExclusions: (cid: string, body: { tableIds: string[]; patterns: string[] }) => http.put<ExclusionRulesResponse>(paths.exclusions(cid), body),
    permissions: (cid: string) => http.get<{ grants: GrantRow[] }>(paths.permissions(cid)),
    putPermissions: (cid: string, grants: GrantWrite[]) => http.put<{ grants: GrantRow[] }>(paths.permissions(cid), { grants }),
    semantic: (cid: string) => http.get<SemanticStatusDto>(paths.semantic(cid)),
    putSemantic: (cid: string, body: SemanticToggleDto) => http.put<SemanticStatusDto>(paths.semantic(cid), body),
    retrySemantic: (cid: string) => http.post<SemanticStatusDto>(paths.semanticRetry(cid)),
    classification: (cid: string) => http.get<ClassificationSettingsDto>(paths.classification(cid)),
    putClassification: (cid: string, body: ClassificationSettingsWriteDto) => http.put<ClassificationSettingsDto>(paths.classification(cid), body),
    retryClassification: (cid: string) => http.post<ClassificationSettingsDto>(paths.classificationRetry(cid)),
    pauseClassification: (cid: string) => http.post<ClassificationSettingsDto>(paths.classificationPause(cid)),
    resumeClassification: (cid: string) => http.post<ClassificationSettingsDto>(paths.classificationResume(cid)),
    classificationUsage: (cid: string, days?: number) => http.get<ClassificationUsageSummaryDto>(paths.classificationUsage(cid, days)),
    classifications: (cid: string, opts?: Parameters<typeof paths.classifications>[1]) => http.get<ClassificationListResponse>(paths.classifications(cid, opts)),
    objectClassification: (cid: string, oid: string) => http.get<ObjectClassificationDto>(paths.objectClassification(cid, oid)),
    requestClassification: (cid: string, oid: string, body: ClassificationRequestDto) => http.post<ObjectClassificationDto>(paths.objectClassification(cid, oid), body),
    decideClassification: (cid: string, oid: string, body: ClassificationDecisionWriteDto) => http.post<ObjectClassificationDto>(paths.objectClassificationDecision(cid, oid), body),
    dependencies: (cid: string, oid: string, opts?: Parameters<typeof paths.dependencies>[2]) => http.get<ObjectDependenciesResponse>(paths.dependencies(cid, oid, opts)),
    changes: (cid: string, opts?: Parameters<typeof paths.changes>[1]) => http.get<SchemaChangesResponse>(paths.changes(cid, opts)),
    objectChanges: (cid: string, oid: string, opts?: Parameters<typeof paths.objectChanges>[2]) => http.get<ObjectChangesResponse>(paths.objectChanges(cid, oid, opts)),
    evidence: (cid: string, oid: string) => http.get<SourceEvidenceResponse>(paths.evidence(cid, oid)),
    extractEvidence: (cid: string, oid: string) => http.post<SourceEvidenceResponse>(paths.evidence(cid, oid)),
    sensitive: (cid: string, opts?: Parameters<typeof paths.sensitive>[1]) => http.get<SensitiveColumnsResponse>(paths.sensitive(cid, opts)),
    writeSensitiveDecisions: (cid: string, body: SensitiveDecisionsWriteDto) => http.post<SensitiveDecisionsResultDto>(paths.sensitiveDecisions(cid), body),
    preview: (cid: string, oid: string, opts?: Parameters<typeof paths.preview>[2]) => http.get<PreviewResponse>(paths.preview(cid, oid, opts)),
    glossary: () => http.get<GlossaryResponse>(paths.glossary()),
    createGlossaryItem: (kind: GlossaryKind, body: Record<string, unknown>) => http.post<Record<string, unknown>>(paths.glossaryItem(kind), body),
    updateGlossaryItem: (kind: GlossaryKind, id: string, body: Record<string, unknown>) => http.put<Record<string, unknown>>(paths.glossaryItem(kind, id), body),
    deleteGlossaryItem: (kind: GlossaryKind, id: string, expectedVersion: number) => http.delete<void>(paths.glossaryItem(kind, id, expectedVersion)),
    importGlossary: (file: File, o: { mode: "merge" | "replace"; dryRun: boolean; kind?: GlossaryKind }) => {
      const form = new FormData();
      form.append("file", file);
      return http.upload<GlossaryImportResultDto>(paths.glossaryImport(o), form);
    },
    naming: (cid: string, o?: Parameters<typeof paths.naming>[1]) => http.get<NamingViolationsResponse>(paths.naming(cid, o)),
    approveNamingExceptions: (cid: string, body: NamingExceptionWriteDto) => http.post<unknown>(paths.namingExceptions(cid), body),
    revokeNamingException: (cid: string, o: { columnId: string; rule: string }) => http.delete<void>(paths.namingExceptions(cid, o)),
    termColumns: (cid: string, term: string) => http.get<TermColumnsResponse>(paths.termColumns(cid, term)),
    comparisons: () => http.get<EnvComparisonListResponse>(paths.comparisons()),
    createComparison: (body: EnvComparisonWriteDto) => http.post<EnvComparisonDto>(paths.comparisons(), body),
    updateComparison: (id: string, body: EnvComparisonWriteDto) => http.put<EnvComparisonDto>(paths.comparison(id), body),
    deleteComparison: (id: string) => http.delete<void>(paths.comparison(id)),
    comparisonResult: (id: string, opts?: Parameters<typeof paths.comparisonResult>[1]) => http.get<EnvComparisonResultResponse>(paths.comparisonResult(id, opts)),
    comparisonObject: (id: string, oid: string, opts?: Parameters<typeof paths.comparisonObject>[2]) => http.get<EnvComparisonObjectResponse>(paths.comparisonObject(id, oid, opts)),
    audit: (f?: Parameters<typeof paths.audit>[0]) => http.get<AuditListResponse>(paths.audit(f)),
    users: (opts?: { q?: string; limit?: number }) => http.get<UsersResponse>(paths.users(opts)),
    createUser: (body: UserCreateDto) => http.post<UserAdminDto>(paths.users(), body),
    updateUser: (uid: string, body: UserUpdateDto) => http.patch<UserAdminDto>(paths.user(uid), body),
    myTokens: () => http.get<ApiTokenListResponse>(paths.myTokens()),
    createMyToken: (body: ApiTokenCreateDto) => http.post<ApiTokenCreatedDto>(paths.myTokens(), body),
    revokeMyToken: (id: string) => http.delete<void>(paths.myToken(id)),
    passkeys: () => http.get<PasskeyListResponse>(paths.passkeys()),
    renamePasskey: (id: string, name: string) => http.patch<PasskeyDto>(paths.passkey(id), { name }),
    deletePasskey: (id: string) => http.delete<void>(paths.passkey(id)),
    passkeyRegisterOptions: () => http.post<PublicKeyCredentialCreationOptionsJSON>(paths.passkeyRegisterOptions()),
    passkeyRegisterVerify: (response: RegistrationResponseJSON, name?: string) => http.post<PasskeyDto>(paths.passkeyRegisterVerify(), { response, ...(name ? { name } : {}) }),
    passkeyLoginOptions: () => http.post<PublicKeyCredentialRequestOptionsJSON>(paths.passkeyLoginOptions()),
    passkeyLoginVerify: (response: AuthenticationResponseJSON) => http.post<{ user: MeResponse["user"] }>(paths.passkeyLoginVerify(), { response }),
    userPasskeys: (uid: string) => http.get<PasskeyListResponse>(paths.userPasskeys(uid)),
    deleteUserPasskeys: (uid: string) => http.delete<void>(paths.userPasskeys(uid)),
    changePassword: (body: PasswordChangeDto) => http.post<void>(paths.password(), body),
  };
}
