import { InvalidArgumentError, ScryptParams, UserRepository, hashPassword } from "@gptdba/core";

export interface UserCreateArgs {
  login: string;
  displayName?: string;
  systemAdmin: boolean;
}

export const MIN_PASSWORD_LENGTH = 12;

export function parseUserCreateArgs(argv: string[]): UserCreateArgs {
  let login: string | undefined;
  let displayName: string | undefined;
  let systemAdmin = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--password" || arg.startsWith("--password=")) {
      throw new Error("Passwords are never accepted as arguments (they end up in shell history and process lists). Pipe the password to stdin or type it at the prompt.");
    } else if (arg === "--login") {
      login = argv[++i];
    } else if (arg === "--display-name") {
      displayName = argv[++i];
    } else if (arg === "--system-admin") {
      systemAdmin = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!login) {
    throw new Error("--login <name> is required");
  }
  return { login, displayName, systemAdmin };
}

export async function readPasswordFromStream(stream: AsyncIterable<string | Buffer>): Promise<string> {
  let text = "";
  for await (const chunk of stream) {
    text += chunk.toString();
  }
  return text.replace(/\r?\n$/, "");
}

export async function runUserCreate(options: { users: UserRepository; args: UserCreateArgs; password: string; params?: ScryptParams }): Promise<{ id: string; login: string; isSystemAdmin: boolean }> {
  if (options.password.length < MIN_PASSWORD_LENGTH) {
    throw new InvalidArgumentError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const user = await options.users.create({
    login: options.args.login,
    displayName: options.args.displayName,
    passwordHash: await hashPassword(options.password, options.params),
    isSystemAdmin: options.args.systemAdmin,
  });
  return { id: user.id, login: user.login, isSystemAdmin: user.isSystemAdmin };
}
