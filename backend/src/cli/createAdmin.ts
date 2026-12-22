/**
 * Create (or recover) an administrator account without the web UI.
 *
 *   node dist/backend/src/cli/createAdmin.js --email a@b.c --name "Site Admin" [--password ...]
 *
 * The password may also come from CREATE_ADMIN_PASSWORD or an interactive prompt; passing it on
 * the command line leaves it in shell history. Runs pending migrations first.
 */
import 'dotenv/config'

import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import pool from '../config/db.js'
import { runMigrations } from '../db/migrate.js'
import { container } from '../container.js'
import { recordAudit } from '../services/auditLog.js'
import { hashPassword, passwordPolicyError } from '../services/passwordService.js'
import { revokeUserSessions } from '../services/userSessions.js'

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

async function resolveInputs(): Promise<{ email: string; fullName: string; password: string }> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      password: { type: 'string' },
    },
  })
  const email = (values.email ?? (await prompt('Admin email: '))).trim().toLowerCase()
  const fullName = (values.name ?? (await prompt('Full name: '))).trim()
  const password =
    values.password ?? process.env.CREATE_ADMIN_PASSWORD ?? (await prompt('Password: '))
  if (!EMAIL_PATTERN.test(email)) throw new Error('A valid --email is required')
  if (!fullName) throw new Error('--name is required')
  const policyError = passwordPolicyError(password)
  if (policyError) throw new Error(policyError)
  return { email, fullName, password }
}

async function main(): Promise<void> {
  const { email, fullName, password } = await resolveInputs()
  await runMigrations()
  const user = await container.userRepository.upsertAdmin(pool, {
    full_name: fullName,
    email,
    password_hash: await hashPassword(password),
  })
  if (!user.created) {
    await revokeUserSessions(pool, user.id)
  }
  await recordAudit(
    {
      actorType: 'system',
      action: user.created ? 'user.create' : 'user.admin_recovered',
      targetType: 'user',
      targetId: user.id,
      metadata: { via: 'create-admin-cli' },
    },
    pool,
  )
  console.log(`${user.created ? 'Created' : 'Updated'} admin ${user.email} (${user.id}).`)
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
  .finally(async () => {
    await pool.end()
  })
