/**
 * Minimal structured logging (JSON lines) for production-friendly aggregation
 * without adding a heavy logging dependency. Always logs a single JSON object per line.
 * Emails, tokens, and credentials are scrubbed before anything is written.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const REDACTED = '[redacted]'
const SENSITIVE_KEY =
  /pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential|password_hash|^email$/i
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi
const LONG_HEX_RE = /\b[a-f0-9]{40,}\b/gi
const URL_TOKEN_RE = /([?&](?:token|access_token|key|secret)=)[^&\s"]+/gi
const MAX_DEPTH = 6

/** Masks emails, JWTs, bearer tokens, opaque hex tokens, and token query params. */
export function scrubString(value: string): string {
  return value
    .replace(JWT_RE, REDACTED)
    .replace(BEARER_RE, `$1 ${REDACTED}`)
    .replace(URL_TOKEN_RE, `$1${REDACTED}`)
    .replace(LONG_HEX_RE, REDACTED)
    .replace(EMAIL_RE, (email) => `${email[0]}***@${email.split('@')[1]}`)
}

/** Deep-copies `value`, redacting sensitive keys and scrubbing string contents. */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubString(value)
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1))
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      SENSITIVE_KEY.test(key) && entry !== null && entry !== undefined
        ? REDACTED
        : scrubValue(entry, depth + 1),
    ]),
  )
}

/** Stable JSON-safe representation of thrown values for structured logs. */
export function serializeError(err: unknown): { err_message: string; err_stack?: string } {
  if (err instanceof Error) {
    return {
      err_message: scrubString(err.message),
      ...(err.stack ? { err_stack: scrubString(err.stack) } : {}),
    }
  }
  return { err_message: scrubString(String(err)) }
}

export function logStructured(
  level: LogLevel,
  message: string,
  fields?: Record<string, unknown>,
): void {
  const payload: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: 'ppe-backend',
    msg: scrubString(message),
    ...(fields ? (scrubValue(fields) as Record<string, unknown>) : {}),
  }
  const line = JSON.stringify(payload)
  if (level === 'error') {
     
    console.error(line)
  } else if (level === 'warn') {
     
    console.warn(line)
  } else {
     
    console.log(line)
  }
}
