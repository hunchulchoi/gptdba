import type { AiClassificationSettings, ConnectionInput, ConnectionPatch, SemanticSearchSettings } from "../domain/connection";

export type { ConnectionInput, ConnectionPatch };

// ── permissions ─────────────────────────────────────────────────────────
/** Connection-level rights, weakest first. Row-data preview is NOT a level: it is a separate flag (ADR §4.6). */
export const CONNECTION_LEVELS = ["read", "collect", "edit", "admin"] as const;
export type ConnectionLevel = (typeof CONNECTION_LEVELS)[number];
export type PermissionNeed = ConnectionLevel | "preview";

export function levelAtLeast(have: ConnectionLevel, need: ConnectionLevel): boolean {
  return CONNECTION_LEVELS.indexOf(have) >= CONNECTION_LEVELS.indexOf(need);
}

export function isConnectionLevel(value: unknown): value is ConnectionLevel {
  return typeof value === "string" && (CONNECTION_LEVELS as readonly string[]).includes(value);
}

export interface ConnectionAccess {
  level: ConnectionLevel;
  canPreview: boolean;
}

export interface UserAccessEntry extends ConnectionAccess {
  connectionId: string;
}

/**
 * Decides what a user may do on a connection. `assert` answers NotFoundError when the user has no access at all
 * (existence is not revealed) and ForbiddenError when they have some access but not the needed right.
 * `listAccessibleConnectionIds` is the trusted SearchScope source: archived connections and disabled users yield nothing.
 */
export interface PermissionService {
  levelFor(userId: string, connectionId: string): Promise<ConnectionAccess | null>;
  assert(userId: string, connectionId: string, need: PermissionNeed): Promise<ConnectionAccess>;
  listAccess(userId: string): Promise<UserAccessEntry[]>;
  listAccessibleConnectionIds(userId: string): Promise<string[]>;
}

/** Evaluates a need against known access; shared by every PermissionService implementation. */
export function satisfies(access: ConnectionAccess, need: PermissionNeed): boolean {
  return need === "preview" ? access.canPreview : levelAtLeast(access.level, need);
}

// ── users and authentication ────────────────────────────────────────────
export interface UserRecord {
  id: string;
  login: string;
  displayName: string;
  isSystemAdmin: boolean;
  disabledAt: string | null;
  /** PHC string; null for IdP-only users. Never leaves the server: map through toAuthUser before exposing. */
  passwordHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewUser {
  login: string;
  displayName?: string;
  passwordHash: string | null;
  isSystemAdmin?: boolean;
}

export interface UserRepository {
  /** Lowercases the login. Duplicate (any case) -> ConflictError, invalid login -> InvalidArgumentError. */
  create(user: NewUser): Promise<UserRecord>;
  getById(id: string): Promise<UserRecord | null>;
  /** Case-insensitive. */
  getByLogin(login: string): Promise<UserRecord | null>;
  /** Disabling revokes all of the user's sessions atomically; re-enabling does not revive them. */
  setDisabled(id: string, disabled: boolean): Promise<void>;
  /**
   * Deliberate password change (user, admin reset). Revokes the user's sessions in the same transaction; pass
   * `keepSessionTokenHash` when the user changes their own password from an authenticated session to keep that one;
   * that session must still be live and belong to the user, else UnauthenticatedError and nothing changes.
   * `expectedHash` makes the write compare-and-set on the stored hash (mismatch -> ConflictError, nothing changes, no
   * session is revoked), so a reset that landed after the old password was verified is never overwritten.
   */
  changePassword(id: string, passwordHash: string | null, options?: { keepSessionTokenHash?: string; expectedHash?: string | null }): Promise<void>;
  /**
   * Parameter upgrade after a successful login. NOT a password change: sessions stay. Compare-and-swap on the hash
   * that was verified, so a concurrent change is never overwritten. Returns whether it swapped.
   */
  rehashOnLogin(id: string, expectedHash: string, newHash: string): Promise<boolean>;
  list(): Promise<UserRecord[]>;
  /** Changes display name and/or admin flag (login and password are separate operations). Blank display name -> InvalidArgumentError, unknown id -> NotFoundError. */
  update(id: string, patch: { displayName?: string; isSystemAdmin?: boolean }): Promise<UserRecord>;
  /** `q`: literal, case-insensitive substring of login or display name (wildcards in `q` are NOT special). Ordered by login. */
  search(options: { q?: string; limit: number; activeOnly?: boolean }): Promise<UserRecord[]>;
  countActiveSystemAdmins(): Promise<number>;
  /**
   * Admin edit in ONE transaction under a store-wide lock: applies display name / admin flag / disabled / password
   * hash together and refuses (InvalidArgumentError) to leave zero active system administrators, even when several
   * server instances race. Disabling or a new hash revokes the user's sessions. Unknown id -> NotFoundError.
   */
  updateGuarded(id: string, change: { displayName?: string; isSystemAdmin?: boolean; disabled?: boolean; passwordHash?: string | null }): Promise<UserRecord>;
}

/** The user as the rest of the system (and the browser) may see them. */
export interface AuthUser {
  id: string;
  login: string;
  displayName: string;
  isSystemAdmin: boolean;
}

export function toAuthUser(user: UserRecord): AuthUser {
  return { id: user.id, login: user.login, displayName: user.displayName, isSystemAdmin: user.isSystemAdmin };
}

/** Verifies credentials. Returns null for ANY failure so callers cannot tell "unknown user" from "wrong password". */
export interface AuthProvider {
  authenticate(login: string, password: string): Promise<AuthUser | null>;
}

// ── sessions ────────────────────────────────────────────────────────────
/** How a session was authenticated (GPTWEB-38). Existing sessions are "password". */
export type SessionAuthMethod = "password" | "passkey";

export interface SessionRecord {
  /** Hex SHA-256 of the cookie token. The token itself is never stored. */
  tokenHash: string;
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  authMethod: SessionAuthMethod;
  /**
   * GPTWEB-38: the passkey (PasskeyRecord.id) this session was created with. Deleting that passkey deletes the session
   * (cascade), and issuing a session for a passkey that is already gone fails with UnauthenticatedError.
   */
  passkeyCredentialId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface SessionStore {
  insert(session: Omit<SessionRecord, "revokedAt" | "authMethod"> & { revokedAt?: string | null; authMethod?: SessionAuthMethod }): Promise<void>;
  find(tokenHash: string): Promise<SessionRecord | null>;
  touch(tokenHash: string, at: string): Promise<void>;
  revoke(tokenHash: string, at: string): Promise<void>;
  /** `exceptTokenHash` keeps one session alive (the caller's own after a password change). */
  revokeAllForUser(userId: string, at: string, exceptTokenHash?: string): Promise<void>;
  /**
   * Passkey registration (GPTWEB-38), atomically: marks the live session `tokenHash` of `userId` as "passkey" and
   * revokes every other live PASSWORD session of that user (sessions that spread before the passkey existed).
   * Returns false (and changes nothing) when that session is not live or belongs to someone else, or when
   * `passkeyCredentialId` (the passkey just registered) no longer exists. A session without a credential link gets
   * tied to `passkeyCredentialId`; one that already has a link keeps it.
   */
  promoteToPasskey(tokenHash: string, userId: string, at: string, passkeyCredentialId?: string | null): Promise<boolean>;
  /** Deletes sessions that expired before `before`; returns how many. */
  deleteExpired(before: string): Promise<number>;
}

// ── connections ─────────────────────────────────────────────────────────
export interface ConnectionRecord {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  options: Record<string, unknown>;
  /** The password itself is write-only: records only say whether one is stored. */
  hasPassword: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ConnectionRepository {
  /** Stores the password (when given) through the SecretVault in the same transaction. Active names are unique (case-insensitive) -> ConflictError. */
  create(input: ConnectionInput, ctx: { createdBy: string | null; password?: string }): Promise<ConnectionRecord>;
  /** Includes archived connections. Malformed ids give null. */
  get(id: string): Promise<ConnectionRecord | null>;
  list(options?: { ids?: string[]; includeArchived?: boolean }): Promise<ConnectionRecord[]>;
  /** `password`: a string replaces, null clears, undefined keeps. */
  update(id: string, patch: ConnectionPatch, options?: { password?: string | null }): Promise<ConnectionRecord>;
  /** Soft delete (GPTWEB-17 §8.1). Idempotent. */
  archive(id: string): Promise<ConnectionRecord>;
  /** Permanent. Callers must be system admins. Cascades to secret, grants, collections, overlays. */
  hardDelete(id: string): Promise<void>;
  /**
   * Stores the semantic-search opt-in (`options.semanticSearch`, GPTWEB-18) without touching the other options. This is
   * the ONLY way to change it: `create`/`update` drop the key from the options they are given and keep the stored value.
   */
  setSemanticSearch(id: string, settings: SemanticSearchSettings): Promise<ConnectionRecord>;
  /**
   * Stores the AI classification opt-in (`options.aiClassification`, GPTWEB-33) without touching the other options.
   * The ONLY way to change it: `create`/`update` drop the key from the options they are given and keep the stored value.
   */
  setAiClassification(id: string, settings: AiClassificationSettings): Promise<ConnectionRecord>;
  /**
   * Sets or clears ONLY `options.aiClassification.paused` in one atomic write (GPTWEB-34), so a stale copy of the other settings
   * can never be written back. False, with nothing written, when the connection is unknown, archived or not opted in.
   */
  setAiClassificationPaused(id: string, paused: boolean): Promise<boolean>;
  /** SERVER-INTERNAL: decrypts the stored password for the DatabaseAdapter. Must never be returned by an API. */
  openPassword(id: string): Promise<string | null>;
}

// ── grants ──────────────────────────────────────────────────────────────
export interface ConnectionGrant {
  connectionId: string;
  userId: string;
  level: ConnectionLevel;
  canPreview: boolean;
  grantedBy: string | null;
  grantedAt: string;
}

export interface GrantInput {
  userId: string;
  level: ConnectionLevel;
  canPreview?: boolean;
}

export interface ConnectionGrantRepository {
  list(connectionId: string): Promise<ConnectionGrant[]>;
  /** Upsert one grant. */
  grant(connectionId: string, grant: GrantInput, grantedBy: string | null): Promise<ConnectionGrant>;
  /** Replaces the whole set atomically. Duplicate or unknown users, bad levels -> InvalidArgumentError; nothing changes. */
  replace(connectionId: string, grants: GrantInput[], grantedBy: string | null): Promise<ConnectionGrant[]>;
  revoke(connectionId: string, userId: string): Promise<void>;
}
