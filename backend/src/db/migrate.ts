import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pool from '../config/db.js'

const MIGRATIONS_TABLE = '_migrations'

function migrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, 'migrations')
}

function listMigrationFiles(): string[] {
  const dir = migrationsDir()
  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b))
}

function checksumFor(contents: string): string {
  return createHash('sha256').update(contents).digest('hex')
}

async function ensureMigrationsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      filename   TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
}

async function appliedFilenames(): Promise<Map<string, string>> {
  const { rows } = await pool.query<{ filename: string; checksum: string }>(
    `SELECT filename, checksum FROM ${MIGRATIONS_TABLE}`,
  )
  const map = new Map<string, string>()
  for (const row of rows) {
    map.set(row.filename, row.checksum)
  }
  return map
}

async function applyMigration(filename: string, sql: string, checksum: string): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(sql)
    await client.query(
      `INSERT INTO ${MIGRATIONS_TABLE} (filename, checksum) VALUES ($1, $2)`,
      [filename, checksum],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function runMigrations(): Promise<void> {
  await ensureMigrationsTable()
  const applied = await appliedFilenames()
  const files = listMigrationFiles()

  for (const filename of files) {
    const fullPath = join(migrationsDir(), filename)
    const sql = readFileSync(fullPath, 'utf-8')
    const checksum = checksumFor(sql)
    const previousChecksum = applied.get(filename)

    if (previousChecksum) {
      if (previousChecksum !== checksum) {
        throw new Error(
          `Migration ${filename} checksum changed (was ${previousChecksum}, now ${checksum}). Migrations must be immutable once applied.`,
        )
      }
      continue
    }

    console.log(`[migrate] applying ${filename}`)
    try {
      await applyMigration(filename, sql, checksum)
      console.log(`[migrate] applied ${filename}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Migration ${filename} failed: ${message}`, { cause: error })
    }
  }
}
