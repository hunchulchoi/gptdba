import { createHash, randomUUID } from "node:crypto";
import {
  AuthUser,
  ForbiddenError,
  InvalidArgumentError,
  LastPasskeyError,
  MAX_PASSKEYS_PER_USER,
  NotFoundError,
  PasskeyDto,
  PasskeyLimitError,
  PasskeyRecord,
  PasskeyStore,
  PasskeyVerificationError,
  SessionService,
  UnauthenticatedError,
  UserRepository,
  WebAuthnChallengeStore,
  toAuthUser,
} from "@gptdba/core";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const MAX_PASSKEY_NAME_LENGTH = 100;
/** ES256, EdDSA, RS256 — the same list is offered at registration and accepted at verification. */
const ALGORITHMS = [-7, -8, -257];
const CEREMONY_TIMEOUT_MS = 5 * 60_000;

export interface PasskeyServiceOptions {
  passkeys: PasskeyStore;
  challenges: WebAuthnChallengeStore;
  users: UserRepository;
  sessions: SessionService;
  rpId: string;
  rpName: string;
  /** Origins a ceremony may come from (GPTDBA_ALLOWED_ORIGINS). */
  origins: string[];
  now?: () => number;
  /** Failure reasons of the WebAuthn library (they only carry the client's own origin/RP data), for the server log. */
  onVerificationFailure?: (kind: "register" | "login", reason: string) => void;
}

export const toPasskeyDto = (record: PasskeyRecord): PasskeyDto => ({
  id: record.id,
  name: record.name,
  deviceType: record.deviceType,
  backedUp: record.backedUp,
  createdAt: record.createdAt,
  ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
});

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The challenge a browser response signed, read from its clientDataJSON (verified later by the library). */
function challengeOf(response: unknown): string | null {
  try {
    const clientDataJSON = (response as { response?: { clientDataJSON?: unknown } })?.response?.clientDataJSON;
    if (typeof clientDataJSON !== "string" || clientDataJSON.length > 4096) {
      return null;
    }
    const challenge = (JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown }).challenge;
    return typeof challenge === "string" && challenge.length > 0 && challenge.length <= 512 ? challenge : null;
  } catch {
    return null;
  }
}

/**
 * Passkey (WebAuthn) ceremonies and management (GPTWEB-38). Everything security relevant is decided here:
 * single-use challenges bound to purpose and user, user verification required, origin and RP ID pinned to the
 * configuration, counter replay protection, and the keep-the-last-passkey rules.
 */
export class PasskeyService {
  private readonly now: () => number;

  constructor(private readonly options: PasskeyServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private async issueChallenge(challenge: string, purpose: "register" | "login", userId: string | null): Promise<void> {
    await this.options.challenges.insert({ hash: sha256Hex(challenge), purpose, userId, expiresAt: new Date(this.now() + CHALLENGE_TTL_MS).toISOString() }, this.iso());
  }

  /** Consumes the challenge the response signed. False for unknown, reused, expired or foreign ones. */
  private async consumeChallenge(response: unknown, purpose: "register" | "login", userId: string | null): Promise<string | null> {
    const challenge = challengeOf(response);
    if (!challenge) {
      return null;
    }
    return (await this.options.challenges.consume(sha256Hex(challenge), purpose, userId, this.iso())) ? challenge : null;
  }

  async registrationOptions(user: AuthUser): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.options.passkeys.listForUser(user.id);
    if (existing.length >= MAX_PASSKEYS_PER_USER) {
      throw new PasskeyLimitError(MAX_PASSKEYS_PER_USER);
    }
    const options = await generateRegistrationOptions({
      rpName: this.options.rpName,
      rpID: this.options.rpId,
      userName: user.login,
      userDisplayName: user.displayName,
      userID: Uint8Array.from(Buffer.from(user.id.replace(/-/g, ""), "hex")),
      attestationType: "none",
      timeout: CEREMONY_TIMEOUT_MS,
      excludeCredentials: existing.map((record) => ({ id: record.credentialId, transports: record.transports })),
      // No authenticatorAttachment and no hints: a phone (QR / hybrid) must stay possible on a PC without a passkey.
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      supportedAlgorithmIDs: ALGORITHMS,
    });
    await this.issueChallenge(options.challenge, "register", user.id);
    return options;
  }

  async verifyRegistration(user: AuthUser, response: unknown, name: string | undefined, sessionToken: string): Promise<PasskeyRecord> {
    const challenge = await this.consumeChallenge(response, "register", user.id);
    if (!challenge) {
      throw new PasskeyVerificationError();
    }
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.options.origins,
        expectedRPID: this.options.rpId,
        requireUserPresence: true,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
    } catch (error) {
      this.options.onVerificationFailure?.("register", (error as Error)?.message ?? "error");
      throw new PasskeyVerificationError();
    }
    if (!verified.verified || !verified.registrationInfo) {
      throw new PasskeyVerificationError();
    }
    const info = verified.registrationInfo;
    const transports = (info.credential.transports ?? (response as RegistrationResponseJSON).response.transports ?? []) as string[];
    const existing = await this.options.passkeys.countForUser(user.id);
    const record: PasskeyRecord = {
      id: randomUUID(),
      userId: user.id,
      credentialId: info.credential.id,
      publicKey: info.credential.publicKey,
      counter: info.credential.counter,
      transports: transports.filter((t) => typeof t === "string" && t.length <= 20).slice(0, 10),
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      name: this.cleanName(name) ?? `패스키 ${existing + 1}`,
      aaguid: info.aaguid ?? null,
      createdAt: this.iso(),
      lastUsedAt: null,
    };
    await this.options.passkeys.insert(record, { max: MAX_PASSKEYS_PER_USER });
    // From now on this session is a passkey session and the password sessions that existed before are gone.
    await this.options.sessions.promoteToPasskey(sessionToken, user.id, record.id);
    return record;
  }

  async loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({ rpID: this.options.rpId, userVerification: "required", timeout: CEREMONY_TIMEOUT_MS });
    await this.issueChallenge(options.challenge, "login", null);
    return options;
  }

  /** The user a valid assertion belongs to. Every failure is the same UnauthenticatedError (nothing about why). */
  async verifyLogin(response: unknown): Promise<{ user: AuthUser; passkeyId: string }> {
    const fail = (): never => {
      throw new UnauthenticatedError("Passkey login failed");
    };
    const challenge = await this.consumeChallenge(response, "login", null);
    const credentialId = (response as { id?: unknown } | null)?.id;
    if (!challenge || typeof credentialId !== "string") {
      return fail();
    }
    const stored = await this.options.passkeys.findByCredentialId(credentialId);
    if (!stored) {
      return fail();
    }
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.options.origins,
        expectedRPID: this.options.rpId,
        requireUserVerification: true,
        credential: { id: stored.credentialId, publicKey: stored.publicKey as Uint8Array<ArrayBuffer>, counter: stored.counter, transports: stored.transports },
      });
    } catch (error) {
      this.options.onVerificationFailure?.("login", (error as Error)?.message ?? "error");
      return fail();
    }
    if (!verified.verified) {
      return fail();
    }
    // The discoverable-credential user handle, when sent, must be the owner of this credential.
    const userHandle = (response as AuthenticationResponseJSON).response.userHandle;
    if (userHandle !== undefined && userHandle !== Buffer.from(stored.userId.replace(/-/g, ""), "hex").toString("base64url")) {
      return fail();
    }
    const user = await this.options.users.getById(stored.userId);
    if (!user || user.disabledAt) {
      return fail();
    }
    // Compare-and-set: of two parallel uses of the same counter only one is accepted.
    if (!(await this.options.passkeys.recordUse(stored.id, stored.counter, verified.authenticationInfo.newCounter, this.iso()))) {
      return fail();
    }
    return { user: toAuthUser(user), passkeyId: stored.id };
  }

  // ── own passkeys ────────────────────────────────────────────────────────
  async list(userId: string): Promise<PasskeyDto[]> {
    return (await this.options.passkeys.listForUser(userId)).map(toPasskeyDto);
  }

  async count(userId: string): Promise<number> {
    return this.options.passkeys.countForUser(userId);
  }

  async rename(userId: string, id: string, name: string): Promise<PasskeyDto> {
    const clean = this.cleanName(name);
    if (!clean) {
      throw new InvalidArgumentError("name must not be blank");
    }
    if (!(await this.options.passkeys.rename(userId, id, clean))) {
      throw new NotFoundError("Passkey", id);
    }
    const renamed = (await this.options.passkeys.listForUser(userId)).find((record) => record.id === id);
    if (!renamed) {
      throw new NotFoundError("Passkey", id);
    }
    return toPasskeyDto(renamed);
  }

  async remove(userId: string, id: string): Promise<void> {
    const result = await this.options.passkeys.delete(userId, id, { keepLast: true });
    if (result === "not_found") {
      throw new NotFoundError("Passkey", id);
    }
    if (result === "last") {
      throw new LastPasskeyError();
    }
  }

  // ── admin recovery ──────────────────────────────────────────────────────
  private async adminTarget(actor: AuthUser, targetId: string): Promise<string> {
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
    const target = await this.options.users.getById(targetId);
    if (!target) {
      throw new NotFoundError("User", targetId);
    }
    return target.id;
  }

  async adminList(actor: AuthUser, targetId: string): Promise<PasskeyDto[]> {
    return this.list(await this.adminTarget(actor, targetId));
  }

  /**
   * Deletes every passkey of the user and ends all their sessions (the lost-device recovery). An admin can never do
   * this to their own account while they have a passkey: that would lock out the one person who can recover others
   * (another admin, or the `user:reset-passkeys` CLI, does it).
   */
  async adminDeleteAll(actor: AuthUser, targetId: string): Promise<number> {
    const id = await this.adminTarget(actor, targetId);
    if (id === actor.id && (await this.options.passkeys.countForUser(id)) > 0) {
      throw new LastPasskeyError();
    }
    const removed = await this.options.passkeys.deleteAllForUser(id);
    await this.options.sessions.revokeAllForUser(id);
    return removed;
  }

  private cleanName(name: string | undefined): string | undefined {
    const clean = name?.trim();
    return clean ? clean.slice(0, MAX_PASSKEY_NAME_LENGTH) : undefined;
  }
}
