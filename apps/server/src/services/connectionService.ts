import {
  AuthUser,
  ConnectionAccess,
  ConnectionGrantRepository,
  ConnectionInput,
  ConnectionPatch,
  ConnectionRecord,
  ConnectionRepository,
  ForbiddenError,
  GrantInput,
  NotFoundError,
  PermissionNeed,
  PermissionService,
  UserRepository,
} from "@gptdba/core";

/** A connection as the browser sees it. There is deliberately no field that could hold the password. */
export interface ConnectionDto extends ConnectionRecord {
  access: ConnectionAccess;
}

export interface GrantDto {
  userId: string;
  login: string | null;
  displayName: string | null;
  level: string;
  canPreview: boolean;
  grantedBy: string | null;
  grantedAt: string;
}

/**
 * Connection use cases. The route guard has already asserted the needed right, and every method asserts it AGAIN
 * (ADR GPTWEB-5 §4.6: guard + service double check), so a future caller that skips the HTTP layer is still safe.
 */
export class ConnectionService {
  constructor(
    private readonly deps: {
      connections: ConnectionRepository;
      grants: ConnectionGrantRepository;
      users: UserRepository;
      permissions: PermissionService;
    },
  ) {}

  /** `includeArchived` (system admins only, else 403) adds archived connections; `archivedAt` marks them. */
  async list(actor: AuthUser, options: { includeArchived?: boolean } = {}): Promise<ConnectionDto[]> {
    if (options.includeArchived) {
      if (!actor.isSystemAdmin) {
        throw new ForbiddenError("system_admin");
      }
      const records = await this.deps.connections.list({ includeArchived: true });
      return records.map((record) => ({ ...record, access: { level: "admin" as const, canPreview: true } }));
    }
    const access = await this.deps.permissions.listAccess(actor.id);
    const byId = new Map(access.map((entry) => [entry.connectionId, entry]));
    const records = await this.deps.connections.list({ ids: [...byId.keys()] });
    return records.map((record) => ({ ...record, access: { level: byId.get(record.id)!.level, canPreview: byId.get(record.id)!.canPreview } }));
  }

  async get(actor: AuthUser, connectionId: string): Promise<ConnectionDto> {
    return this.load(actor, connectionId, "read");
  }

  async create(actor: AuthUser, input: ConnectionInput, password?: string): Promise<ConnectionDto> {
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
    const record = await this.deps.connections.create(input, { createdBy: actor.id, ...(password === undefined ? {} : { password }) });
    return { ...record, access: { level: "admin", canPreview: true } };
  }

  async update(actor: AuthUser, connectionId: string, patch: ConnectionPatch, password?: string | null): Promise<ConnectionDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    await this.deps.connections.update(connectionId, patch, password === undefined ? {} : { password });
    return this.load(actor, connectionId, "admin");
  }

  /** Soft delete; system admins only (GPTWEB-37 §1). */
  async archive(actor: AuthUser, connectionId: string): Promise<ConnectionDto> {
    const access = await this.deps.permissions.assert(actor.id, connectionId, "admin");
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
    // Not re-loaded through the permission check: once archived, a regular admin no longer sees the connection.
    return { ...(await this.deps.connections.archive(connectionId)), access };
  }

  /** Permanent; system admins only, even when the caller is an admin of the connection. */
  async hardDelete(actor: AuthUser, connectionId: string): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
    await this.deps.connections.hardDelete(connectionId);
  }

  async listGrants(actor: AuthUser, connectionId: string): Promise<GrantDto[]> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    return this.describeGrants(await this.deps.grants.list(connectionId));
  }

  async replaceGrants(actor: AuthUser, connectionId: string, grants: GrantInput[]): Promise<GrantDto[]> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    return this.describeGrants(await this.deps.grants.replace(connectionId, grants, actor.id));
  }

  /** Server-side only (collection jobs, connection tests): the decrypted password never goes into a DTO. */
  async passwordFor(actor: AuthUser, connectionId: string, need: PermissionNeed): Promise<string | null> {
    await this.deps.permissions.assert(actor.id, connectionId, need);
    return this.deps.connections.openPassword(connectionId);
  }

  private async load(actor: AuthUser, connectionId: string, need: PermissionNeed): Promise<ConnectionDto> {
    const access = await this.deps.permissions.assert(actor.id, connectionId, need);
    const record = await this.deps.connections.get(connectionId);
    if (!record) {
      throw new NotFoundError("Connection");
    }
    return { ...record, access };
  }

  private async describeGrants(grants: Awaited<ReturnType<ConnectionGrantRepository["list"]>>): Promise<GrantDto[]> {
    return Promise.all(
      grants.map(async (grant) => {
        const user = await this.deps.users.getById(grant.userId);
        return { userId: grant.userId, login: user?.login ?? null, displayName: user?.displayName ?? null, level: grant.level, canPreview: grant.canPreview, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt };
      }),
    );
  }
}
