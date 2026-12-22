import nodemailer from 'nodemailer'

import { logStructured } from '../lib/logger.js'
import type { EmailMessage } from './emailTemplates.js'

const DEFAULT_SMTP_PORT = 587

function smtpPort(): number {
  const parsed = Number(process.env.EMAIL_SMTP_PORT?.trim())
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SMTP_PORT
}

type Transporter = ReturnType<typeof nodemailer.createTransport>

let cachedTransporter: Transporter | null | undefined

/** Built lazily so importing this module never requires SMTP env (tests, scripts). */
function transporter(): Transporter | null {
  if (cachedTransporter !== undefined) return cachedTransporter
  const host = process.env.EMAIL_SMTP_HOST?.trim()
  const user = process.env.EMAIL_SMTP_USER?.trim()
  const pass = process.env.EMAIL_SMTP_PASS?.trim()
  const port = smtpPort()
  cachedTransporter =
    host && user && pass
      ? nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } })
      : null
  return cachedTransporter
}

export function isEmailConfigured(): boolean {
  return Boolean(transporter() && process.env.EMAIL_FROM?.trim())
}

export const sendEmail = async (to: string, subject: string, html: string): Promise<void> => {
  const smtp = transporter()
  const fromEmail = process.env.EMAIL_FROM?.trim()
  if (!smtp || !fromEmail) {
    logStructured('warn', 'email_not_configured', { subject })
    return
  }
  await smtp.sendMail({ from: fromEmail, to, subject, html })
}

export const sendTemplate = (to: string, message: EmailMessage): Promise<void> =>
  sendEmail(to, message.subject, message.html)
