import { PasskeyStore, SessionStore, UserRepository } from "@gptdba/core";

export interface ResetPasskeysArgs {
  login: string;
}

export function parseResetPasskeysArgs(argv: string[]): ResetPasskeysArgs {
  let login: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--login") {
      login = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!login) {
    throw new Error("--login <name> is required");
  }
  return { login };
}

/**
 * Break-glass recovery (GPTWEB-38 §3): removes every passkey of the user and ends all their sessions. The next
 * login is password -> enrollment session -> new passkey. Needed when the only system admin lost their device (an
 * admin cannot clear their own passkeys through the API).
 */
export async function runResetPasskeys(options: { users: UserRepository; passkeys: PasskeyStore; sessions: SessionStore; args: ResetPasskeysArgs; now?: () => number }): Promise<{ id: string; login: string; removed: number }> {
  const user = await options.users.getByLogin(options.args.login);
  if (!user) {
    throw new Error("Unknown user");
  }
  const removed = await options.passkeys.deleteAllForUser(user.id);
  await options.sessions.revokeAllForUser(user.id, new Date((options.now ?? Date.now)()).toISOString());
  return { id: user.id, login: user.login, removed };
}
