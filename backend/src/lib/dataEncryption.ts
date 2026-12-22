import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** AES-256-GCM for small secrets at rest (webhook HMAC keys). */
export const ENCRYPTED_PREFIX = 'enc:v1:'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const KEY_BYTES = 32

/**
 * Accepts 32 bytes encoded as 64 hex chars or base64. Returns null when unset so dev setups can
 * run without a key; production refuses to start without one (see `assertEncryptionConfigured`).
 */
export function encryptionKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.DATA_ENCRYPTION_KEY?.trim()
  if (!raw) return null
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64')
  if (key.length !== KEY_BYTES) {
    throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)')
  }
  return key
}

export function assertEncryptionConfigured(env: NodeJS.ProcessEnv = process.env): void {
  const key = encryptionKeyFromEnv(env)
  if (!key && env.NODE_ENV === 'production') {
    throw new Error('DATA_ENCRYPTION_KEY is required in production')
  }
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(ENCRYPTED_PREFIX)
}

export function encryptSecret(plaintext: string, key: Buffer | null = encryptionKeyFromEnv()): string {
  if (!key || isEncrypted(plaintext)) return plaintext
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENCRYPTED_PREFIX}${[iv, tag, ciphertext].map((b) => b.toString('base64')).join(':')}`
}

/** Legacy plaintext values pass through unchanged so a rolling upgrade keeps signing webhooks. */
export function decryptSecret(value: string, key: Buffer | null = encryptionKeyFromEnv()): string {
  if (!isEncrypted(value)) return value
  if (!key) {
    throw new Error('DATA_ENCRYPTION_KEY is required to decrypt stored secrets')
  }
  const [ivB64, tagB64, ctB64] = value.slice(ENCRYPTED_PREFIX.length).split(':')
  if (!ivB64 || !tagB64 || ctB64 === undefined) {
    throw new Error('Malformed encrypted secret')
  }
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}
