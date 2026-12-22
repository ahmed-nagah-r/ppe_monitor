import 'dotenv/config'
import pkg from 'pg'
const { Pool } = pkg

function requirePositiveNumberEnv(name: string): number {
  const rawValue = process.env[name]?.trim()
  if (!rawValue) {
    throw new Error(`${name} is required`)
  }
  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`)
  }
  return parsed
}

type PoolSsl = false | { rejectUnauthorized: boolean }

/**
 * TLS is off by default (local Postgres container on the compose network).
 * Set DATABASE_SSL=true for a remote server; certificates are verified unless
 * DATABASE_SSL_REJECT_UNAUTHORIZED=false.
 */
export function sslForPool(env: NodeJS.ProcessEnv = process.env): PoolSsl {
  if (env.DATABASE_SSL?.trim().toLowerCase() !== 'true') {
    return false
  }
  const rejectUnauthorized =
    env.DATABASE_SSL_REJECT_UNAUTHORIZED?.trim().toLowerCase() !== 'false'
  return { rejectUnauthorized }
}

function buildPool() {
  const databaseUrl = process.env.DATABASE_URL?.trim()
  const poolMax = requirePositiveNumberEnv('PG_POOL_MAX')
  const idleTimeoutMs = requirePositiveNumberEnv('PG_IDLE_TIMEOUT_MS')

  if (databaseUrl) {
    const poolOpts: ConstructorParameters<typeof Pool>[0] = {
      connectionString: databaseUrl,
      max: poolMax,
      idleTimeoutMillis: idleTimeoutMs,
      connectionTimeoutMillis: 15_000,
    }
    // Only override when explicitly configured so `?sslmode=` in the URL still works.
    if (process.env.DATABASE_SSL?.trim()) {
      poolOpts.ssl = sslForPool()
    }
    return new Pool(poolOpts)
  }

  const requiredEnvVars = [
    'POSTGRES_HOST',
    'POSTGRES_PORT',
    'POSTGRES_USER',
    'POSTGRES_PASSWORD',
    'POSTGRES_DB',
  ] as const

  const missingEnvVars = requiredEnvVars.filter((varName) => !process.env[varName])
  if (missingEnvVars.length > 0) {
    throw new Error(
      `Set DATABASE_URL or all of: ${requiredEnvVars.join(', ')}. Missing: ${missingEnvVars.join(', ')}`,
    )
  }

  return new Pool({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB,
    max: poolMax,
    idleTimeoutMillis: idleTimeoutMs,
    ssl: sslForPool(),
    connectionTimeoutMillis: 15_000,
  })
}

const pool = buildPool()

export default pool
