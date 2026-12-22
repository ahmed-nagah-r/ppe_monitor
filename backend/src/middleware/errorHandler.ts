import type { NextFunction, Request, Response } from 'express'

import { AppError } from '../../../shared/errors/AppError.js'
import { logStructured, serializeError } from '../lib/logger.js'

function requestContext(req: Request): Record<string, unknown> {
  return {
    request_id: req.requestId,
    method: req.method,
    path: req.path,
    user_id: req.user?.id,
  }
}

/** body-parser / http-errors style client errors (malformed JSON, payload too large). */
function clientErrorStatus(err: unknown): number | null {
  const candidate = err as { status?: unknown; expose?: unknown } | null
  const status = typeof candidate?.status === 'number' ? candidate.status : null
  return status && status >= 400 && status < 500 && candidate?.expose === true ? status : null
}

/** Global error handler — register last in `app.ts`. Keeps `{ error: string }` for API clients. */
export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    if (!err.isOperational) {
      logStructured('error', 'app_error', {
        code: err.code,
        ...serializeError(err),
        ...requestContext(req),
      })
    }
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    })
    return
  }

  const clientStatus = clientErrorStatus(err)
  if (clientStatus) {
    res.status(clientStatus).json({ error: 'Invalid request', code: 'BAD_REQUEST' })
    return
  }

  logStructured('error', 'unhandled_error', { ...serializeError(err), ...requestContext(req) })
  res.status(500).json({
    error: 'An unexpected error occurred',
    code: 'INTERNAL_ERROR',
  })
}
