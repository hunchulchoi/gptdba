import { randomUUID } from "node:crypto";
import { AiClassificationSettings, SemanticSearchSettings, canonicalUuid, normalizeConnectionFields, normalizeLogin } from "../domain/connection";
import { ConflictError, ForbiddenError, InvalidArgumentError, NotFoundError, UnauthenticatedError } from "../errors";
import {
  CONNECTION_LEVELS,
  ConnectionAccess,
  ConnectionGrant,
  ConnectionGrantRepository,
  ConnectionInput,
  ConnectionPatch,
  ConnectionRecord,
  ConnectionRepository,
  GrantInput,
  NewUser,
  PermissionNeed,
  PermissionService,
  SessionRecord,
  SessionStore,
  UserAccessEntry,
  UserRecord,
  UserRepository,
  isConnectionLevel,
  satisfies,
} from "../ports/accessControl";
import type { SecretEnvelope, SecretVault } from "../ports/secretVault";
import { randomBytes } from "node:crypto";
import type { InMemoryPasskeyStore } from "./inMemoryPasskeyStore";
import { EnvelopeSecretVault, createKeyRing } from "../security/secretVault";

const nowIso = (): string => new Date().toISOString();

export class InMemoryUserRepository implements UserRepository {
  private readonly rows = new Map<string, UserRecord>();
  /** Wired by createInMemoryAccessControl: disabling / password changes revoke sessions "in the same transaction". */
  sessions?: SessionStore;

  async create(user: NewUser): Promise<UserRecord> {
    const login = normalizeLogin(user.login);
    if (user.passwordHash !== null && !user.passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    if ([...this.rows.values()].some((row) => row.login === login)) {
      throw new ConflictError("Login already exists");
    }
    const at = nowIso();
    const record: UserRecord = {
      id: randomUUID(),
      login,
      displayName: user.displayName?.trim() || login,
      isSystemAdmin: user.isSystemAdmin ?? false,
      disabledAt: null,
      passwordHash: user.passwordHash,
      createdAt: at,
      updatedAt: at,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async getById(id: string): Promise<UserRecord | null> {
    const row = this.rows.get(canonicalUuid(id) ?? "");
    return row ? { ...row } : null;
  }

  async getByLogin(login: string): Promise<UserRecord | null> {
    const wanted = String(login).trim().toLowerCase();
    const row = [...this.rows.values()].find((candidate) => candidate.login === wanted);
    return row ? { ...row } : null;
  }

  async setDisabled(id: string, disabled: boolean): Promise<void> {
    const row = this.require(id);
    row.disabledAt = disabled ? (row.disabledAt ?? nowIso()) : null;
    row.updatedAt = nowIso();
    if (disabled) {
      await this.sessions?.revokeAllForUser(row.id, nowIso());
    }
  }

  async changePassword(id: string, passwordHash: string | null, options: { keepSessionTokenHash?: string; expectedHash?: string | null } = {}): Promise<void> {
    if (passwordHash !== null && !passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    const stale = (): boolean => options.expectedHash !== undefined && this.require(id).passwordHash !== options.expectedHash;
    if (stale()) {
      throw new ConflictError("Password changed in the meantime");
    }
    if (options.keepSessionTokenHash !== undefined) {
      await this.requireLiveSession(id, options.keepSessionTokenHash);
      if (stale()) {
        throw new ConflictError("Password changed in the meantime");
      }
    }
    const row = this.require(id);
    row.passwordHash = passwordHash;
    row.updatedAt = nowIso();
    await this.sessions?.revokeAllForUser(row.id, nowIso(), options.keepSessionTokenHash);
  }

  async rehashOnLogin(id: string, expectedHash: string, newHash: string): Promise<boolean> {
    const row = this.rows.get(canonicalUuid(id) ?? "");
    if (!row || row.passwordHash !== expectedHash) {
      return false;
    }
    row.passwordHash = newHash;
    row.updatedAt = nowIso();
    return true;
  }

  async list(): Promise<UserRecord[]> {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  private async requireLiveSession(userId: string, tokenHash: string): Promise<void> {
    const session = this.sessions ? await this.sessions.find(tokenHash) : null;
    if (this.sessions && (!session || session.revokedAt || session.userId !== this.require(userId).id)) {
      throw new UnauthenticatedError();
    }
  }

  async updateGuarded(id: string, change: { displayName?: string; isSystemAdmin?: boolean; disabled?: boolean; passwordHash?: string | null }): Promise<UserRecord> {
    // Everything up to the session revocation runs without an await, so concurrent calls cannot interleave.
    const row = this.require(id);
    if (change.displayName !== undefined && change.displayName.trim() === "") {
      throw new InvalidArgumentError("displayName must not be blank");
    }
    if (change.passwordHash !== undefined && change.passwordHash !== null && !change.passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    const losesAdmin = row.isSystemAdmin && !row.disabledAt && (change.disabled === true || change.isSystemAdmin === false);
    if (losesAdmin && [...this.rows.values()].filter((r) => r.isSystemAdmin && !r.disabledAt).length <= 1) {
      throw new InvalidArgumentError("The last active system administrator cannot be disabled or demoted");
    }
    if (change.displayName !== undefined) row.displayName = change.displayName.trim();
    if (change.isSystemAdmin !== undefined) row.isSystemAdmin = change.isSystemAdmin;
    if (change.disabled !== undefined) row.disabledAt = change.disabled ? (row.disabledAt ?? nowIso()) : null;
    if (change.passwordHash !== undefined) row.passwordHash = change.passwordHash;
    row.updatedAt = nowIso();
    const result = { ...row };
    if (change.disabled === true || change.passwordHash !== undefined) {
      await this.sessions?.revokeAllForUser(row.id, nowIso());
    }
    return result;
  }

  async update(id: string, patch: { displayName?: string; isSystemAdmin?: boolean }): Promise<UserRecord> {
    const row = this.require(id);
    if (patch.displayName !== undefined && patch.displayName.trim() === "") {
      throw new InvalidArgumentError("displayName must not be blank");
    }
    if (patch.displayName !== undefined) {
      row.displayName = patch.displayName.trim();
    }
    if (patch.isSystemAdmin !== undefined) {
      row.isSystemAdmin = patch.isSystemAdmin;
    }
    row.updatedAt = nowIso();
    return { ...row };
  }

  async search(options: { q?: string; limit: number; activeOnly?: boolean }): Promise<UserRecord[]> {
    const needle = options.q?.trim().toLowerCase();
    return [...this.rows.values()]
      .filter((row) => (!options.activeOnly || !row.disabledAt) && (!needle || row.login.includes(needle) || row.displayName.toLowerCase().includes(needle)))
      .sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0))
      .slice(0, options.limit)
      .map((row) => ({ ...row }));
  }

  async countActiveSystemAdmins(): Promise<number> {
    return [...this.rows.values()].filter((row) => row.isSystemAdmin && !row.disabledAt).length;
  }

  private require(id: string): UserRecord {
    const row = this.rows.get(canonicalUuid(id) ?? "");
    if (!row) {
      throw new NotFoundError("User");
    }
    return row;
  }
}

export class InMemorySessionStore implements SessionStore {
  private readonly rows = new Map<string, SessionRecord>();
  /** How many times `touch` ran (lets tests assert write throttling). */
  touchCount = 0;

  private passkeys?: InMemoryPasskeyStore;

  /** Mimics the foreign key `sessions.passkey_credential_id -> passkeys (on delete cascade)` against this passkey store. */
  bindPasskeys(passkeys: InMemoryPasskeyStore): void {
    this.passkeys = passkeys;
    passkeys.onRemoved((id) => {
      for (const [key, row] of this.rows) {
        if (row.passkeyCredentialId === id) {
          this.rows.delete(key);
        }
      }
    });
  }

  async insert(session: Omit<SessionRecord, "revokedAt" | "authMethod"> & { revokedAt?: string | null; authMethod?: SessionRecord["authMethod"] }): Promise<void> {
    if (session.passkeyCredentialId && this.passkeys && !this.passkeys.has(session.passkeyCredentialId)) {
      throw new UnauthenticatedError("Passkey login failed"); // foreign key violation: the credential is gone
    }
    this.rows.set(session.tokenHash, { ...session, passkeyCredentialId: session.passkeyCredentialId ?? null, revokedAt: session.revokedAt ?? null, authMethod: session.authMethod ?? "password" });
  }

  async promoteToPasskey(tokenHash: string, userId: string, at: string, passkeyCredentialId?: string | null): Promise<boolean> {
    const row = this.rows.get(tokenHash);
    if (!row || row.userId !== userId || row.revokedAt) {
      return false;
    }
    if (passkeyCredentialId && this.passkeys && !this.passkeys.has(passkeyCredentialId)) {
      return false;
    }
    for (const other of this.rows.values()) {
      if (other.userId === userId && !other.revokedAt && other.authMethod === "password" && other.tokenHash !== tokenHash) {
        other.revokedAt = at;
      }
    }
    row.authMethod = "passkey";
    row.passkeyCredentialId = row.passkeyCredentialId ?? passkeyCredentialId ?? null;
    return true;
  }

  async find(tokenHash: string): Promise<SessionRecord | null> {
    const row = this.rows.get(tokenHash);
    return row ? { ...row } : null;
  }

  async touch(tokenHash: string, at: string): Promise<void> {
    this.touchCount += 1;
    const row = this.rows.get(tokenHash);
    if (row) {
      row.lastSeenAt = at;
    }
  }

  async revoke(tokenHash: string, at: string): Promise<void> {
    const row = this.rows.get(tokenHash);
    if (row && !row.revokedAt) {
      row.revokedAt = at;
    }
  }

  async revokeAllForUser(userId: string, at: string, exceptTokenHash?: string): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.userId === userId && !row.revokedAt && row.tokenHash !== exceptTokenHash) {
        row.revokedAt = at;
      }
    }
  }

  async deleteExpired(before: string): Promise<number> {
    let count = 0;
    for (const [key, row] of this.rows) {
      if (Date.parse(row.expiresAt) < Date.parse(before)) {
        this.rows.delete(key);
        count += 1;
      }
    }
    return count;
  }

  /** Everything stored, for "no raw token anywhere" assertions. */
  dump(): SessionRecord[] {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }
}

export class InMemoryConnectionRepository implements ConnectionRepository {
  private readonly rows = new Map<string, ConnectionRecord>();
  private readonly secrets = new Map<string, SecretEnvelope>();
  /** Called when a connection is hard-deleted so grants disappear with it. */
  onHardDelete?: (id: string) => void;

  constructor(private readonly vault: SecretVault) {}

  async create(input: ConnectionInput, ctx: { createdBy: string | null; password?: string }): Promise<ConnectionRecord> {
    const fields = normalizeConnectionFields(input);
    this.assertNameFree(fields.name);
    const at = nowIso();
    const record: ConnectionRecord = {
      id: randomUUID(),
      name: fields.name,
      adapterId: fields.adapterId,
      host: fields.host,
      port: fields.port,
      databaseName: fields.databaseName,
      username: fields.username,
      options: { ...(fields.options ?? {}) },
      hasPassword: false,
      createdBy: ctx.createdBy,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
    };
    if (ctx.password !== undefined) {
      this.secrets.set(record.id, await this.vault.seal(record.id, JSON.stringify({ password: ctx.password })));
      record.hasPassword = true;
    }
    this.rows.set(record.id, record);
    return { ...record };
  }

  async get(id: string): Promise<ConnectionRecord | null> {
    const row = this.rows.get(canonicalUuid(id) ?? "");
    return row ? { ...row } : null;
  }

  async list(options: { ids?: string[]; includeArchived?: boolean } = {}): Promise<ConnectionRecord[]> {
    const ids = options.ids ? new Set(options.ids.map((value) => canonicalUuid(value) ?? value)) : undefined;
    return [...this.rows.values()]
      .filter((row) => (options.includeArchived || !row.archivedAt) && (!ids || ids.has(row.id)))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => ({ ...row }));
  }

  async update(rawId: string, patch: ConnectionPatch, options: { password?: string | null } = {}): Promise<ConnectionRecord> {
    const id = canonicalUuid(rawId) ?? "";
    const row = this.rows.get(id);
    if (!row) {
      throw new NotFoundError("Connection");
    }
    const fields = normalizeConnectionFields(patch);
    if (fields.options && !("indexExclusions" in fields.options) && row.options.indexExclusions !== undefined) {
      fields.options = { ...fields.options, indexExclusions: row.options.indexExclusions };
    }
    if (fields.options && row.options.semanticSearch !== undefined) {
      fields.options = { ...fields.options, semanticSearch: row.options.semanticSearch };
    }
    if (fields.options && row.options.aiClassification !== undefined) {
      fields.options = { ...fields.options, aiClassification: row.options.aiClassification };
    }
    if (fields.name !== undefined && fields.name.toLowerCase() !== row.name.toLowerCase() && !row.archivedAt) {
      this.assertNameFree(fields.name);
    }
    Object.assign(row, Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)), { updatedAt: nowIso() });
    if (typeof options.password === "string") {
      this.secrets.set(id, await this.vault.seal(id, JSON.stringify({ password: options.password })));
      row.hasPassword = true;
    } else if (options.password === null) {
      this.secrets.delete(id);
      row.hasPassword = false;
    }
    return { ...row };
  }

  async setSemanticSearch(rawId: string, settings: SemanticSearchSettings): Promise<ConnectionRecord> {
    const row = this.rows.get(canonicalUuid(rawId) ?? "");
    if (!row) {
      throw new NotFoundError("Connection");
    }
    row.options = { ...row.options, semanticSearch: { ...settings } };
    row.updatedAt = nowIso();
    return { ...row };
  }

  async setAiClassification(rawId: string, settings: AiClassificationSettings): Promise<ConnectionRecord> {
    const row = this.rows.get(canonicalUuid(rawId) ?? "");
    if (!row) {
      throw new NotFoundError("Connection");
    }
    row.options = { ...row.options, aiClassification: { ...settings } };
    row.updatedAt = nowIso();
    return { ...row };
  }

  async setAiClassificationPaused(rawId: string, paused: boolean): Promise<boolean> {
    const row = this.rows.get(canonicalUuid(rawId) ?? "");
    const stored = row?.options.aiClassification as AiClassificationSettings | undefined;
    if (!row || row.archivedAt || !stored || stored.enabled !== true) {
      return false;
    }
    const { paused: _old, ...rest } = stored;
    row.options = { ...row.options, aiClassification: paused ? { ...rest, paused: true } : rest };
    row.updatedAt = nowIso();
    return true;
  }

  async archive(id: string): Promise<ConnectionRecord> {
    const row = this.rows.get(canonicalUuid(id) ?? "");
    if (!row) {
      throw new NotFoundError("Connection");
    }
    row.archivedAt ??= nowIso();
    return { ...row };
  }

  async hardDelete(rawId: string): Promise<void> {
    const id = canonicalUuid(rawId) ?? "";
    if (!this.rows.delete(id)) {
      throw new NotFoundError("Connection");
    }
    this.secrets.delete(id);
    this.onHardDelete?.(id);
  }

  async openPassword(rawId: string): Promise<string | null> {
    const id = canonicalUuid(rawId) ?? "";
    if (!this.rows.has(id)) {
      throw new NotFoundError("Connection");
    }
    const envelope = this.secrets.get(id);
    return envelope ? (JSON.parse(await this.vault.open(id, envelope)) as { password: string }).password : null;
  }

  private assertNameFree(name: string): void {
    const lowered = name.toLowerCase();
    if ([...this.rows.values()].some((row) => !row.archivedAt && row.name.toLowerCase() === lowered)) {
      throw new ConflictError("A connection with this name already exists");
    }
  }
}

export class InMemoryGrantRepository implements ConnectionGrantRepository {
  private readonly rows = new Map<string, ConnectionGrant>();

  constructor(
    private readonly users: InMemoryUserRepository,
    private readonly connections: InMemoryConnectionRepository,
  ) {}

  private key = (connectionId: string, userId: string): string => `${canonicalUuid(connectionId)}:${canonicalUuid(userId)}`;

  async list(rawConnectionId: string): Promise<ConnectionGrant[]> {
    const connectionId = canonicalUuid(rawConnectionId);
    return [...this.rows.values()].filter((grant) => grant.connectionId === connectionId).map((grant) => ({ ...grant }));
  }

  async grant(rawConnectionId: string, input: GrantInput, grantedBy: string | null): Promise<ConnectionGrant> {
    const connectionId = canonicalUuid(rawConnectionId) ?? rawConnectionId;
    await this.validate(connectionId, [input]);
    return this.put(connectionId, input, grantedBy);
  }

  async replace(rawConnectionId: string, grants: GrantInput[], grantedBy: string | null): Promise<ConnectionGrant[]> {
    const connectionId = canonicalUuid(rawConnectionId) ?? rawConnectionId;
    await this.validate(connectionId, grants);
    for (const [key, row] of this.rows) {
      if (row.connectionId === connectionId) {
        this.rows.delete(key);
      }
    }
    return grants.map((grant) => this.put(connectionId, grant, grantedBy));
  }

  async revoke(connectionId: string, userId: string): Promise<void> {
    this.rows.delete(this.key(connectionId, userId));
  }

  removeConnection(connectionId: string): void {
    for (const [key, row] of this.rows) {
      if (row.connectionId === connectionId) {
        this.rows.delete(key);
      }
    }
  }

  /** @internal for the in-memory PermissionService. */
  find(connectionId: string, userId: string): ConnectionGrant | undefined {
    return this.rows.get(this.key(connectionId, userId));
  }

  /** @internal */
  forUser(userId: string): ConnectionGrant[] {
    const canonical = canonicalUuid(userId);
    return [...this.rows.values()].filter((grant) => grant.userId === canonical);
  }

  private put(connectionId: string, input: GrantInput, grantedBy: string | null): ConnectionGrant {
    const grant: ConnectionGrant = { connectionId, userId: canonicalUuid(input.userId) ?? input.userId, level: input.level, canPreview: input.canPreview ?? false, grantedBy, grantedAt: nowIso() };
    this.rows.set(this.key(connectionId, input.userId), grant);
    return { ...grant };
  }

  private async validate(connectionId: string, grants: GrantInput[]): Promise<void> {
    if (!(await this.connections.get(connectionId))) {
      throw new NotFoundError("Connection");
    }
    const seen = new Set<string>();
    for (const grant of grants) {
      if (!isConnectionLevel(grant.level)) {
        throw new InvalidArgumentError(`level must be one of ${CONNECTION_LEVELS.join(", ")}`);
      }
      const canonical = canonicalUuid(grant.userId) ?? grant.userId;
      if (seen.has(canonical)) {
        throw new InvalidArgumentError("Duplicate user in grants");
      }
      seen.add(canonical);
      if (!(await this.users.getById(grant.userId))) {
        throw new InvalidArgumentError("Unknown user");
      }
    }
  }
}

export class InMemoryPermissionService implements PermissionService {
  constructor(
    private readonly users: InMemoryUserRepository,
    private readonly connections: InMemoryConnectionRepository,
    private readonly grants: InMemoryGrantRepository,
  ) {}

  async levelFor(userId: string, connectionId: string): Promise<ConnectionAccess | null> {
    const user = await this.users.getById(userId);
    const cid = canonicalUuid(connectionId);
    if (!user || user.disabledAt || !cid) {
      return null;
    }
    const connection = await this.connections.get(cid);
    if (!connection) {
      return null;
    }
    if (user.isSystemAdmin) {
      return { level: "admin", canPreview: true };
    }
    const grant = connection.archivedAt ? undefined : this.grants.find(cid, user.id);
    return grant ? { level: grant.level, canPreview: grant.canPreview } : null;
  }

  async assert(userId: string, connectionId: string, need: PermissionNeed): Promise<ConnectionAccess> {
    const access = await this.levelFor(userId, connectionId);
    if (!access) {
      throw new NotFoundError("Connection");
    }
    if (!satisfies(access, need)) {
      throw new ForbiddenError(need);
    }
    return access;
  }

  async listAccess(userId: string): Promise<UserAccessEntry[]> {
    const user = await this.users.getById(userId);
    if (!user || user.disabledAt) {
      return [];
    }
    const live = await this.connections.list();
    if (user.isSystemAdmin) {
      return live.map((connection) => ({ connectionId: connection.id, level: "admin" as const, canPreview: true }));
    }
    const liveIds = new Set(live.map((connection) => connection.id));
    return this.grants
      .forUser(user.id)
      .filter((grant) => liveIds.has(grant.connectionId))
      .map((grant) => ({ connectionId: grant.connectionId, level: grant.level, canPreview: grant.canPreview }));
  }

  async listAccessibleConnectionIds(userId: string): Promise<string[]> {
    return (await this.listAccess(userId)).map((entry) => entry.connectionId);
  }
}

export interface InMemoryAccessControl {
  users: InMemoryUserRepository;
  sessions: InMemorySessionStore;
  connections: InMemoryConnectionRepository;
  grants: InMemoryGrantRepository;
  permissions: InMemoryPermissionService;
  vault: SecretVault;
}

/** A complete in-memory stack with a throwaway key; the reference the Postgres implementations are compared to. */
export function createInMemoryAccessControl(vault?: SecretVault): InMemoryAccessControl {
  const secretVault = vault ?? new EnvelopeSecretVault(createKeyRing({ current: "test", keys: { test: randomBytes(32) } }));
  const users = new InMemoryUserRepository();
  const connections = new InMemoryConnectionRepository(secretVault);
  const grants = new InMemoryGrantRepository(users, connections);
  connections.onHardDelete = (id) => grants.removeConnection(id);
  const sessions = new InMemorySessionStore();
  users.sessions = sessions;
  return { users, sessions, connections, grants, permissions: new InMemoryPermissionService(users, connections, grants), vault: secretVault };
}
