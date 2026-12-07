import bcrypt from "bcryptjs";
import { config } from "../core/config";

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, config.BCRYPT_ROUNDS);
}

export function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

/**
 * Password policy: 6 to 128 characters and not all one repeated character.
 */
export function passwordProblem(password: string, ..._personal: string[]): string | null {
  if (password.length < 6) return "Use at least 6 characters";
  if (password.length > 128) return "Use at most 128 characters";
  if (/^(.)\1+$/.test(password)) return "That password is too easy to guess";
  return null;
}
