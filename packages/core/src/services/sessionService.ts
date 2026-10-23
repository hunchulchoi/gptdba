import { createHash, randomBytes } from "node:crypto";
import type { AuthUser, SessionAuthMethod, SessionRecord, SessionStore, UserRepository } from "../ports/accessControl";
import { toAuthUser } from "../ports/accessControl";

export const DEFAULT_IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_ABSOLUTE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_TOUCH_INTERVAL_MS = 60 * 1000;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The only form of a token that is ever stored. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface SessionServiceOptions {
  store: SessionStore;
  users: UserRepository;
  idleTimeoutMs?: number;
  absoluteTimeoutMs?: number;
  /** last_seen_at is written at most this often per session. */
  touchIntervalMs?: number;
  now?: () => number;
}

export interface IssuedSession {
  /** Goes into the cookie, once. */
  token: string;
  expiresAt: string;
}

export interface ResolvedSession {
  user: AuthUser;
  session: SessionRecord;
}

export class SessionService {
  readonly idleTimeoutMs: number;
  readonly absoluteTimeoutMs: number;
  private readonly touchIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SessionServiceOptions) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.absoluteTimeoutMs = options.absoluteTimeoutMs ?? DEFAULT_ABSOLUTE_TIMEOUT_MS;
    this.touchIntervalMs = options.touchIntervalMs ?? DEFAULT_TOUCH_INTERVAL_MS;
    this.now = options.now ?? Date.now;
  }

  async issue(userId: string, meta: { ip?: string | null; userAgent?: string | null; authMethod?: SessionAuthMethod; passkeyCredentialId?: string | null } = {}): Promise<IssuedSession> {
    const token = randomBytes(32).toString("base64url");
    const at = this.now();
    const expiresAt = new Date(at + this.absoluteTimeoutMs).toISOString();
    await this.options.store.insert({
      tokenHash: hashSessionToken(token),
      userId,
      createdAt: new Date(at).toISOString(),
      lastSeenAt: new Date(at).toISOString(),
      expiresAt,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 256) ?? null,
      authMethod: meta.authMethod ?? "password",
      passkeyCredentialId: meta.passkeyCredentialId ?? null,
    });
    return { token, expiresAt };
  }

  /** The user behind a live token, or null (unknown, malformed, revoked, idle, expired, user disabled or gone). */
  async resolve(token: string): Promise<ResolvedSession | null> {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      return null;
    }
    const tokenHash = hashSessionToken(token);
    const session = await this.options.store.find(tokenHash);
    if (!session || session.revokedAt) {
      return null;
    }
    const at = this.now();
    const lastSeen = Date.parse(session.lastSeenAt);
    if (Date.parse(session.expiresAt) <= at || lastSeen + this.idleTimeoutMs <= at) {
      return null;
    }
    const user = await this.options.users.getById(session.userId);
    if (!user || user.disabledAt) {
      return null;
    }
    if (at - lastSeen >= this.touchIntervalMs) {
      const iso = new Date(at).toISOString();
      await this.options.store.touch(tokenHash, iso);
      session.lastSeenAt = iso;
    }
    return { user: toAuthUser(user), session };
  }

  async revoke(token: string): Promise<void> {
    if (typeof token === "string" && TOKEN_PATTERN.test(token)) {
      await this.options.store.revoke(hashSessionToken(token), new Date(this.now()).toISOString());
    }
  }

  /** Passkey registration (GPTWEB-38): this session becomes a passkey session, the user's other password sessions end. */
  async promoteToPasskey(token: string, userId: string, passkeyCredentialId?: string | null): Promise<boolean> {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      return false;
    }
    return this.options.store.promoteToPasskey(hashSessionToken(token), userId, new Date(this.now()).toISOString(), passkeyCredentialId);
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.options.store.revokeAllForUser(userId, new Date(this.now()).toISOString());
  }
}
