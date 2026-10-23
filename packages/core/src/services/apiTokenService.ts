import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { API_TOKEN_PREFIX, ApiTokenDto, MAX_API_TOKENS_PER_USER } from "../api/contracts";
import { InvalidArgumentError, NotFoundError } from "../errors";
import type { ApiTokenRecord, ApiTokenStore } from "../ports/apiTokens";
import { AuthUser, UserRepository, toAuthUser } from "../ports/accessControl";

export const DEFAULT_TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;
export const MAX_TOKEN_NAME_LENGTH = 100;
export const TOKEN_TOUCH_INTERVAL_MS = 60 * 1000;
const LIST_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** `gptdba_pat_` + 43 base64url characters (32 random bytes). */
const TOKEN_PATTERN = /^gptdba_pat_[A-Za-z0-9_-]{43}$/;

export function hashApiToken(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function looksLikeApiToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export const toApiTokenDto = (record: ApiTokenRecord): ApiTokenDto => ({
  id: record.id,
  name: record.name,
  prefix: record.prefix,
  scopes: [...record.scopes],
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
  ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
  ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
});

export interface ApiTokenServiceOptions {
  store: ApiTokenStore;
  users: UserRepository;
  now?: () => number;
  maxPerUser?: number;
}

export interface ResolvedApiToken {
  user: AuthUser;
  token: ApiTokenDto;
}

export class ApiTokenService {
  private readonly now: () => number;
  private readonly maxPerUser: number;

  constructor(private readonly options: ApiTokenServiceOptions) {
    this.now = options.now ?? Date.now;
    this.maxPerUser = options.maxPerUser ?? MAX_API_TOKENS_PER_USER;
  }

  /** Returns the raw secret once; only its hash is stored. */
  async create(userId: string, input: { name: unknown; expiresInDays?: unknown }): Promise<{ token: ApiTokenDto; secret: string }> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 1 || name.length > MAX_TOKEN_NAME_LENGTH) {
      throw new InvalidArgumentError(`name must be 1..${MAX_TOKEN_NAME_LENGTH} characters`);
    }
    const days = input.expiresInDays ?? DEFAULT_TOKEN_DAYS;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) {
      throw new InvalidArgumentError(`expiresInDays must be an integer between 1 and ${MAX_TOKEN_DAYS}`);
    }
    const random = randomBytes(32).toString("base64url");
    const secret = `${API_TOKEN_PREFIX}${random}`;
    const at = this.now();
    const record: ApiTokenRecord = {
      id: randomUUID(),
      userId,
      name,
      prefix: `${API_TOKEN_PREFIX}${random.slice(0, 4)}`,
      scopes: ["read"],
      tokenHash: hashApiToken(secret),
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + days * DAY_MS).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.options.store.insert(record, { maxActive: this.maxPerUser, now: record.createdAt });
    return { token: toApiTokenDto(record), secret };
  }

  async list(userId: string): Promise<ApiTokenDto[]> {
    return (await this.options.store.listForUser(userId, LIST_LIMIT)).map(toApiTokenDto);
  }

  /** Only the owner's token can be revoked; anything else is "not found" (no probing of other users' ids). */
  async revoke(userId: string, id: string): Promise<void> {
    if (!(await this.options.store.revoke(userId, id, new Date(this.now()).toISOString()))) {
      throw new NotFoundError("Token", id);
    }
  }

  /** The live token behind a raw secret and its (enabled) user, or null for anything else. */
  async resolve(secret: string): Promise<ResolvedApiToken | null> {
    if (typeof secret !== "string" || !TOKEN_PATTERN.test(secret)) {
      return null;
    }
    const wanted = hashApiToken(secret);
    const record = await this.options.store.findByHash(wanted);
    // The store already matched by hash; comparing again in constant time keeps a lookalike store from being trusted.
    if (!record || record.tokenHash.length !== wanted.length || !timingSafeEqual(Buffer.from(record.tokenHash), Buffer.from(wanted))) {
      return null;
    }
    const at = this.now();
    if (record.revokedAt || Date.parse(record.expiresAt) <= at) {
      return null;
    }
    // Checked on every request: disabling a user kills their tokens at once.
    const user = await this.options.users.getById(record.userId);
    if (!user || user.disabledAt) {
      return null;
    }
    const last = record.lastUsedAt ? Date.parse(record.lastUsedAt) : Number.NEGATIVE_INFINITY;
    if (at - last >= TOKEN_TOUCH_INTERVAL_MS) {
      const iso = new Date(at).toISOString();
      await this.options.store.touch(record.id, iso, TOKEN_TOUCH_INTERVAL_MS);
      record.lastUsedAt = iso;
    }
    return { user: toAuthUser(user), token: toApiTokenDto(record) };
  }
}
