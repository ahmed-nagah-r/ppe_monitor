export type EmailMessage = { subject: string; html: string }

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char])
}

/** Human-readable duration for "This link expires in ..." lines. */
export function formatExpiry(minutes: number): string {
  const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`
  if (minutes % 1440 === 0) return plural(minutes / 1440, 'day')
  if (minutes % 60 === 0) return plural(minutes / 60, 'hour')
  return plural(minutes, 'minute')
}

export function inviteEmail(input: {
  fullName: string
  setupUrl: string
  expiresInMinutes: number
  resent?: boolean
}): EmailMessage {
  const intro = input.resent
    ? 'An administrator invited you. Open the link below to verify your email and set your password:'
    : 'An administrator created your account. Use the link below to verify your email and choose your password:'
  return {
    subject: 'Complete your PPE Monitor account',
    html: `<p>Hello ${escapeHtml(input.fullName)},</p>
       <p>${intro}</p>
       <p><a href="${escapeHtml(input.setupUrl)}">Activate account</a></p>
       <p>This link expires in ${formatExpiry(input.expiresInMinutes)}.</p>`,
  }
}

export function passwordResetEmail(input: {
  fullName: string
  resetUrl: string
  expiresInMinutes: number
}): EmailMessage {
  return {
    subject: 'Reset your PPE Monitor password',
    html: `<p>Hello ${escapeHtml(input.fullName)},</p>
       <p>Use the link below to reset your password:</p>
       <p><a href="${escapeHtml(input.resetUrl)}">Reset password</a></p>
       <p>This link expires in ${formatExpiry(input.expiresInMinutes)}.</p>
       <p>If you did not request a reset, you can ignore this email.</p>`,
  }
}

export function temporaryPasswordEmail(input: {
  fullName: string
  temporaryPassword: string
  loginUrl: string
}): EmailMessage {
  return {
    subject: 'Your PPE Monitor password was reset',
    html: `<p>Hello ${escapeHtml(input.fullName)},</p>
       <p>An administrator reset your password. Sign in with this temporary password; you will be asked to choose a new one:</p>
       <p><code>${escapeHtml(input.temporaryPassword)}</code></p>
       <p><a href="${escapeHtml(input.loginUrl)}">Sign in</a></p>
       <p>All existing sessions for your account were signed out.</p>`,
  }
}
