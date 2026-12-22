import { randomInt } from 'node:crypto'

import bcrypt from 'bcrypt'

export const BCRYPT_COST = 12
const DEFAULT_MIN_LENGTH = 10
/** bcrypt silently truncates input beyond 72 bytes. */
const MAX_PASSWORD_BYTES = 72

/** Small denylist of the most common passwords that still pass the length rule. */
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  '1234567890',
  '12345678910',
  '0123456789',
  '1q2w3e4r5t',
  '1qaz2wsx3edc',
  'qwertyuiop',
  'qwerty1234',
  'qwerty12345',
  'asdfghjkl1',
  'password12',
  'password123',
  'password1234',
  'passw0rd123',
  'p@ssw0rd123',
  'iloveyou123',
  'letmein1234',
  'welcome123',
  'welcome1234',
  'admin12345',
  'administrator',
  'changeme123',
  'football123',
  'baseball123',
  'superman123',
  'trustno1234',
  'monkey12345',
  'dragon12345',
  'sunshine123',
  'princess123',
  'abcdefghij',
  'abc1234567',
  'aaaaaaaaaa',
  'zxcvbnm123',
  'ppemonitor',
  'ppemonitor1',
  'ppemonitor123',
  'safety1234',
  'safety12345',
])

const TEMP_PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*'
const TEMP_PASSWORD_LENGTH = 16

export function passwordMinLength(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.PASSWORD_MIN_LENGTH?.trim())
  return Number.isInteger(parsed) && parsed >= DEFAULT_MIN_LENGTH ? parsed : DEFAULT_MIN_LENGTH
}

/** Returns a user-facing reason when the password is rejected, otherwise null. */
export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== 'string') return 'Password is required'
  const minLength = passwordMinLength()
  if (password.length < minLength) {
    return `Password must be at least ${minLength} characters`
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return `Password must be at most ${MAX_PASSWORD_BYTES} bytes`
  }
  if (/^(.)\1+$/.test(password)) {
    return 'Password must not repeat a single character'
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return 'Password is too common; choose a less predictable one'
  }
  return null
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_COST)
}

let dummyHash: Promise<string> | null = null

/** Compares in constant-ish time even when the account has no hash (unknown or erased user). */
export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  if (!hash) {
    dummyHash ??= bcrypt.hash('dummy-password-for-timing', BCRYPT_COST)
    await bcrypt.compare(password, await dummyHash)
    return false
  }
  return bcrypt.compare(password, hash)
}

export function generateTemporaryPassword(length = TEMP_PASSWORD_LENGTH): string {
  let password = ''
  while (password.length < length || passwordPolicyError(password)) {
    password = Array.from({ length }, () => TEMP_PASSWORD_CHARS[randomInt(TEMP_PASSWORD_CHARS.length)]).join('')
  }
  return password
}
