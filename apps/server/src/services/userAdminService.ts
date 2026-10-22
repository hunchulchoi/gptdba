import {
  AuthUser,
  ForbiddenError,
  InvalidArgumentError,
  PermissionService,
  ScryptParams,
  UserAdminDto,
  UserCreateDto,
  UserLookupDto,
  UserRecord,
  UserRepository,
  UserUpdateDto,
  assertValidNewPassword,
  hashPassword,
  verifyPassword,
} from "@gptdba/core";

export const DEFAULT_USER_LIMIT = 20;
export const MAX_USER_LIMIT = 50;

export const toUserAdminDto = (user: UserRecord): UserAdminDto => ({
  id: user.id,
  login: user.login,
  displayName: user.displayName,
  isSystemAdmin: user.isSystemAdmin,
  disabled: user.disabledAt !== null,
  createdAt: user.createdAt,
});

// Field-by-field on purpose: nothing but these three can reach the lookup response.
const toLookupDto = (user: UserRecord): UserLookupDto => ({ id: user.id, login: user.login, displayName: user.displayName });

/**
 * User administration. Routes check nothing themselves: every method re-asserts the actor's right (guard + service
 * double check, like ConnectionService). Password material never leaves: results are DTOs built field by field.
 */
export class UserAdminService {
  constructor(private readonly deps: { users: UserRepository; permissions: PermissionService; params?: ScryptParams }) {}

  /** System admins: everyone (full records). Connection admins: active users, lookup fields only. Others: 403. */
  async list(actor: AuthUser, options: { q?: string; limit?: number }): Promise<(UserAdminDto | UserLookupDto)[]> {
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_USER_LIMIT, 1), MAX_USER_LIMIT);
    if (actor.isSystemAdmin) {
      return (await this.deps.users.search({ q: options.q, limit })).map(toUserAdminDto);
    }
    const access = await this.deps.permissions.listAccess(actor.id);
    if (!access.some((entry) => entry.level === "admin")) {
      throw new ForbiddenError("connection_admin");
    }
    return (await this.deps.users.search({ q: options.q, limit, activeOnly: true })).map(toLookupDto);
  }

  async create(actor: AuthUser, input: UserCreateDto): Promise<UserAdminDto> {
    this.requireSystemAdmin(actor);
    assertValidNewPassword(input.password);
    const record = await this.deps.users.create({
      login: input.login,
      displayName: input.displayName,
      passwordHash: await hashPassword(input.password, this.deps.params),
      isSystemAdmin: input.isSystemAdmin ?? false,
    });
    return toUserAdminDto(record);
  }

  async update(actor: AuthUser, targetId: string, patch: UserUpdateDto): Promise<UserAdminDto> {
    this.requireSystemAdmin(actor);
    if (patch.password !== undefined) {
      assertValidNewPassword(patch.password);
    }
    if (patch.displayName !== undefined && patch.displayName.trim() === "") {
      throw new InvalidArgumentError("displayName must not be blank");
    }
    const self = targetId.toLowerCase() === actor.id.toLowerCase();
    if (self && (patch.disabled === true || patch.isSystemAdmin === false)) {
      throw new InvalidArgumentError("You cannot disable or demote your own account");
    }
    if (self && patch.password !== undefined) {
      throw new InvalidArgumentError("Change your own password through the account page");
    }
    const passwordHash = patch.password === undefined ? undefined : await hashPassword(patch.password, this.deps.params);
    // One DB transaction under a store-wide lock (repository): safe across server instances, unlike an in-process check.
    return toUserAdminDto(
      await this.deps.users.updateGuarded(targetId, {
        displayName: patch.displayName,
        isSystemAdmin: patch.isSystemAdmin,
        disabled: patch.disabled,
        passwordHash, // a new hash revokes every session of the user
      }),
    );
  }

  /**
   * Step 1 of a self change: checks the current password and returns the stored hash it was checked against (the
   * compare-and-set token for `setOwnPassword`), or null when it does not match / cannot be used.
   */
  async verifyOwnPassword(actor: AuthUser, currentPassword: string): Promise<string | null> {
    const record = await this.deps.users.getById(actor.id);
    if (!record || record.disabledAt || !record.passwordHash) {
      return null;
    }
    const check = await verifyPassword(currentPassword, record.passwordHash, this.deps.params);
    return check.ok ? record.passwordHash : null;
  }

  /**
   * Step 2: writes only if the hash is still `expectedHash` (an admin reset in between wins -> ConflictError) and the
   * caller's session is still live; keeps that session and revokes the others.
   */
  async setOwnPassword(actor: AuthUser, newPassword: string, proof: { sessionTokenHash: string; expectedHash: string }): Promise<void> {
    assertValidNewPassword(newPassword);
    await this.deps.users.changePassword(actor.id, await hashPassword(newPassword, this.deps.params), { keepSessionTokenHash: proof.sessionTokenHash, expectedHash: proof.expectedHash });
  }

  private requireSystemAdmin(actor: AuthUser): void {
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
  }
}
