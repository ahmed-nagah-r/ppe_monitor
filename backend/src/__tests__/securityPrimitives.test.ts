import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

import {
  assertEncryptionConfigured,
  decryptSecret,
  encryptSecret,
  encryptionKeyFromEnv,
} from '../lib/dataEncryption.js'
import { scrubString, scrubValue } from '../lib/logger.js'
import {
  clearSessionRevocations,
  isTokenRevoked,
  markSessionsRevoked,
} from '../lib/sessionRevocation.js'
import {
  generateTemporaryPassword,
  passwordPolicyError,
  verifyPassword,
} from '../services/passwordService.js'

describe('passwordService', () => {
  it('enforces minimum length, denylist and repeated characters', () => {
    expect(passwordPolicyError('short1!')).toMatch(/at least 10/)
    expect(passwordPolicyError('password123')).toMatch(/common/i)
    expect(passwordPolicyError('aaaaaaaaaaaa')).not.toBeNull()
    expect(passwordPolicyError('correct horse battery')).toBeNull()
  })

  it('generates policy-compliant temporary passwords', () => {
    const temp = generateTemporaryPassword()
    expect(temp).toHaveLength(16)
    expect(passwordPolicyError(temp)).toBeNull()
    expect(generateTemporaryPassword()).not.toBe(temp)
  })

  it('verifyPassword is false when there is no stored hash', async () => {
    expect(await verifyPassword('whatever-password', null)).toBe(false)
  })
})

describe('dataEncryption', () => {
  const key = randomBytes(32)

  it('round-trips with AES-256-GCM and randomizes the IV', () => {
    const a = encryptSecret('hmac-secret', key)
    const b = encryptSecret('hmac-secret', key)
    expect(a).toMatch(/^enc:v1:/)
    expect(a).not.toBe(b)
    expect(decryptSecret(a, key)).toBe('hmac-secret')
  })

  it('detects tampering', () => {
    const value = encryptSecret('hmac-secret', key)
    const separator = value.lastIndexOf(':')
    const ciphertext = Buffer.from(value.slice(separator + 1), 'base64')
    ciphertext[0] ^= 0x01
    const tampered = `${value.slice(0, separator + 1)}${ciphertext.toString('base64')}`
    expect(() => decryptSecret(tampered, key)).toThrow()
  })

  it('passes legacy plaintext through and stays plaintext without a key', () => {
    expect(decryptSecret('legacy', key)).toBe('legacy')
    expect(encryptSecret('plain', null)).toBe('plain')
  })

  it('parses hex/base64 keys and requires one in production', () => {
    expect(encryptionKeyFromEnv({ DATA_ENCRYPTION_KEY: key.toString('hex') })).toEqual(key)
    expect(encryptionKeyFromEnv({ DATA_ENCRYPTION_KEY: key.toString('base64') })).toEqual(key)
    expect(() => encryptionKeyFromEnv({ DATA_ENCRYPTION_KEY: 'too-short' })).toThrow()
    expect(() => assertEncryptionConfigured({ NODE_ENV: 'production' })).toThrow()
    expect(() => assertEncryptionConfigured({ NODE_ENV: 'development' })).not.toThrow()
  })
})

describe('logger scrubbing', () => {
  it('masks tokens, bearer headers, and emails in strings', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl'
    const out = scrubString(`login alice@example.com Bearer ${jwt} ?token=abc123`)
    expect(out).not.toContain('alice@')
    expect(out).not.toContain(jwt)
    expect(out).not.toContain('abc123')
  })

  it('redacts sensitive keys deeply', () => {
    expect(
      scrubValue({ password: 'x', nested: { authorization: 'y', ok: 1 }, secret: 'z' }),
    ).toEqual({ password: '[redacted]', nested: { authorization: '[redacted]', ok: 1 }, secret: '[redacted]' })
  })
})

describe('sessionRevocation', () => {
  afterEach(() => clearSessionRevocations())

  it('revokes tokens issued at or before the revocation second', () => {
    const revokedAt = Date.UTC(2026, 0, 1, 12, 0, 0)
    markSessionsRevoked('u1', revokedAt)
    const sec = Math.floor(revokedAt / 1000)
    expect(isTokenRevoked({ id: 'u1', iat: sec - 10 })).toBe(true)
    expect(isTokenRevoked({ id: 'u1', iat: sec })).toBe(true)
    expect(isTokenRevoked({ id: 'u1', iat: sec + 1 })).toBe(false)
    expect(isTokenRevoked({ id: 'u2', iat: sec - 10 })).toBe(false)
  })
})
