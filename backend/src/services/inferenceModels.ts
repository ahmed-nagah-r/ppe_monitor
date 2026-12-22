import type { Pool } from 'pg'

import { inferenceServiceUrl } from '../config/runtime.js'
import { logStructured, serializeError } from '../lib/logger.js'
import { recordAudit } from './auditLog.js'

export const ACTIVE_MODEL_SETTING_KEY = 'active_model'

const READ_TIMEOUT_MS = 5_000
const DEFAULT_ACTIVATE_TIMEOUT_MS = 120_000
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000

export type ActiveModel = {
  version: string
  filename: string
  classes: string[]
  unmapped_classes: string[]
}

export type AvailableWeights = {
  weights_dir: string
  files: { filename: string; size_bytes: number; sha256: string }[]
}

export type LoadedModel = ActiveModel & { active: boolean } & Record<string, unknown>

export type PersistedModel = { filename: string }

export type ModelsOverview = {
  active: ActiveModel | null
  persisted: PersistedModel | null
  available: AvailableWeights | null
  loaded: LoadedModel[]
  inference_ok: boolean
}

/** Non-2xx inference reply, or the service being unreachable (status 502). */
export class InferenceModelError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'InferenceModelError'
  }
}

function positiveNumberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]?.trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function detailOf(body: unknown, status: number): string {
  const detail = (body as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string') return detail
  return detail ? JSON.stringify(detail) : `Inference responded with HTTP ${status}`
}

async function inferenceAdminRequest<T>(
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Internal-Secret': process.env.PPE_INTERNAL_API_SECRET?.trim() ?? '',
  }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  let response: Response
  try {
    response = await fetch(`${inferenceServiceUrl()}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? READ_TIMEOUT_MS),
    })
  } catch (error) {
    throw new InferenceModelError(502, `Inference service unavailable: ${serializeError(error).err_message}`)
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new InferenceModelError(response.status, detailOf(body, response.status))
  }
  return body as T
}

const activateTimeoutMs = (): number =>
  positiveNumberEnv('INFERENCE_MODEL_ACTIVATE_TIMEOUT_MS', DEFAULT_ACTIVATE_TIMEOUT_MS)

export const inferenceModelClient = {
  available: () => inferenceAdminRequest<AvailableWeights>('/models/available'),
  loaded: async (): Promise<LoadedModel[]> =>
    (await inferenceAdminRequest<{ models?: LoadedModel[] }>('/models')).models ?? [],
  activate: async (filename: string): Promise<ActiveModel> =>
    (
      await inferenceAdminRequest<{ active: ActiveModel }>('/models/activate', {
        method: 'POST',
        body: { filename },
        timeoutMs: activateTimeoutMs(),
      })
    ).active,
  rollback: async (): Promise<ActiveModel> =>
    (
      await inferenceAdminRequest<{ active: ActiveModel }>('/models/rollback', {
        method: 'POST',
        timeoutMs: activateTimeoutMs(),
      })
    ).active,
}

export async function getPersistedModel(db: Pool): Promise<PersistedModel | null> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT value FROM system_setting WHERE key = $1`,
    [ACTIVE_MODEL_SETTING_KEY],
  )
  const filename = (rows[0]?.value as { filename?: unknown } | undefined)?.filename
  return typeof filename === 'string' && filename ? { filename } : null
}

export async function persistActiveModel(
  db: Pool,
  filename: string,
  updatedBy: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO system_setting (key, value, updated_at, updated_by)
     VALUES ($1, $2::jsonb, NOW(), $3)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
    [ACTIVE_MODEL_SETTING_KEY, JSON.stringify({ filename }), updatedBy],
  )
}

function settledValue<T>(result: PromiseSettledResult<T>): T | null {
  return result.status === 'fulfilled' ? result.value : null
}

export async function getModelsOverview(db: Pool): Promise<ModelsOverview> {
  const [persisted, available, loaded] = await Promise.all([
    getPersistedModel(db),
    inferenceModelClient.available().then(
      (value) => ({ status: 'fulfilled', value }) as const,
      (reason: unknown) => ({ status: 'rejected', reason }) as const,
    ),
    inferenceModelClient.loaded().then(
      (value) => ({ status: 'fulfilled', value }) as const,
      (reason: unknown) => ({ status: 'rejected', reason }) as const,
    ),
  ])
  const loadedModels = settledValue(loaded) ?? []
  const activeEntry = loadedModels.find((model) => model.active)
  return {
    active: activeEntry
      ? {
          version: activeEntry.version,
          filename: activeEntry.filename,
          classes: activeEntry.classes,
          unmapped_classes: activeEntry.unmapped_classes,
        }
      : null,
    persisted,
    available: settledValue(available),
    loaded: loadedModels,
    inference_ok: available.status === 'fulfilled' && loaded.status === 'fulfilled',
  }
}

export type ReconcileOutcome = 'no_preference' | 'in_sync' | 'activated' | 'inference_unavailable' | 'failed'

let lastFailedFilename: string | null = null

/** Re-applies the persisted model when inference restarted with a different (default) one. */
export async function reconcileActiveModel(db: Pool): Promise<ReconcileOutcome> {
  const persisted = await getPersistedModel(db)
  if (!persisted) return 'no_preference'

  let loaded: LoadedModel[]
  try {
    loaded = await inferenceModelClient.loaded()
  } catch {
    return 'inference_unavailable'
  }
  if (loaded.find((model) => model.active)?.filename === persisted.filename) {
    lastFailedFilename = null
    return 'in_sync'
  }

  try {
    const active = await inferenceModelClient.activate(persisted.filename)
    lastFailedFilename = null
    logStructured('info', 'model_reconciled', { filename: active.filename, version: active.version })
    await recordAudit(
      { actorType: 'system', action: 'model.reconcile', targetType: 'model', targetId: active.filename },
      db,
    )
    return 'activated'
  } catch (error) {
    if (lastFailedFilename !== persisted.filename) {
      logStructured('warn', 'model_reconcile_failed', {
        filename: persisted.filename,
        ...serializeError(error),
      })
      lastFailedFilename = persisted.filename
    }
    return error instanceof InferenceModelError && error.status === 502
      ? 'inference_unavailable'
      : 'failed'
  }
}

export function startModelReconciler(db: Pool): void {
  const intervalMs = positiveNumberEnv('MODEL_RECONCILE_INTERVAL_MS', DEFAULT_RECONCILE_INTERVAL_MS)
  let running = false
  const run = (): void => {
    if (running) return
    running = true
    void reconcileActiveModel(db)
      .catch((error) => logStructured('error', 'model_reconcile_error', serializeError(error)))
      .finally(() => {
        running = false
      })
  }
  run()
  setInterval(run, intervalMs).unref()
  logStructured('info', 'model_reconciler_enabled', { interval_ms: intervalMs })
}
