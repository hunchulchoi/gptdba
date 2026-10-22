import { InvalidArgumentError } from "../errors";

/** Shared by the CLI (`user:create`) and the admin API so both enforce the same password rules. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;

export function assertValidNewPassword(password: unknown): asserts password is string {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new InvalidArgumentError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new InvalidArgumentError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
}
