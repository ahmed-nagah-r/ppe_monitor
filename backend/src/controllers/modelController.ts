import type { Request, Response } from 'express'

import { ValidationError } from '../../../shared/errors/index.js'
import pool from '../config/db.js'
import { auditRequest } from '../services/auditLog.js'
import {
  type ActiveModel,
  InferenceModelError,
  getModelsOverview,
  getPersistedModel,
  inferenceModelClient,
  persistActiveModel,
} from '../services/inferenceModels.js'
import { asyncHandler } from './_base.js'

const WEIGHTS_FILENAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}\.pt$/

function sendInferenceError(res: Response, error: unknown): boolean {
  if (!(error instanceof InferenceModelError)) return false
  res.status(error.status >= 400 && error.status < 600 ? error.status : 502).json({
    error: error.message,
  })
  return true
}

async function switchModel(
  req: Request,
  res: Response,
  action: 'model.activate' | 'model.rollback',
  call: () => Promise<ActiveModel>,
): Promise<void> {
  const previous = await getPersistedModel(pool)
  let active: ActiveModel
  try {
    active = await call()
  } catch (error) {
    if (sendInferenceError(res, error)) {
      void auditRequest(req, `${action}.failed`, { type: 'model' }, {
        error: (error as Error).message,
      })
      return
    }
    throw error
  }
  await persistActiveModel(pool, active.filename, req.user?.id ?? null)
  void auditRequest(req, action, { type: 'model', id: active.filename }, {
    version: active.version,
    previous_filename: previous?.filename ?? null,
  })
  res.json({ active, persisted: { filename: active.filename } })
}

export const getModels = asyncHandler(async (_req: Request, res: Response): Promise<void> => {
  res.json(await getModelsOverview(pool))
})

export const activateModel = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const filename = String((req.body ?? {}).filename ?? '').trim()
  if (!WEIGHTS_FILENAME.test(filename) || filename.includes('..')) {
    throw new ValidationError('filename must be a .pt file name inside the weights directory')
  }
  await switchModel(req, res, 'model.activate', () => inferenceModelClient.activate(filename))
})

export const rollbackModel = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  await switchModel(req, res, 'model.rollback', () => inferenceModelClient.rollback())
})
