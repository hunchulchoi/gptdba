import type { AuthProvider, AuthUser, UserRepository } from "../ports/accessControl";
import { toAuthUser } from "../ports/accessControl";
import { DEFAULT_SCRYPT_PARAMS, ScryptParams, hashPassword, verifyPassword } from "../security/passwordHash";

// A real hash of a throwaway password, so unknown/disabled/passwordless logins cost the same as a wrong password.
let decoy: Promise<string> | undefined;
const decoyHash = (params: ScryptParams): Promise<string> => (decoy ??= hashPassword("decoy-password-not-used", params));

export class PasswordAuthProvider implements AuthProvider {
  private readonly params: ScryptParams;

  constructor(private readonly options: { users: UserRepository; params?: ScryptParams }) {
    this.params = options.params ?? DEFAULT_SCRYPT_PARAMS;
  }

  async authenticate(login: string, password: string): Promise<AuthUser | null> {
    const user = typeof login === "string" ? await this.options.users.getByLogin(login.trim()) : null;
    const usable = user && user.passwordHash && !user.disabledAt ? user : null;
    const check = await verifyPassword(String(password ?? ""), usable?.passwordHash ?? (await decoyHash(this.params)), this.params);
    if (!usable || !check.ok) {
      return null;
    }
    if (check.needsRehash) {
      // Compare-and-swap on the hash we verified; sessions are untouched (this is not a password change).
      await this.options.users.rehashOnLogin(usable.id, usable.passwordHash as string, await hashPassword(password, this.params));
    }
    return toAuthUser(usable);
  }
}
