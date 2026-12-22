import type { NextFunction, Request, Response } from 'express'

import { logStructured, serializeError } from '../lib/logger.js'

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req, res, next).catch(next)
  }
}

export function sendOk<T>(res: Response, data: T, statusCode = 200): void {
  res.status(statusCode).json(data)
}

export function sendCreated<T>(res: Response, data: T): void {
  sendOk(res, data, 201)
}

/** Logs the scrubbed error and answers with a generic 500 so internals (SQL, paths) never leak. */
export function sendInternalError(req: Request, res: Response, err: unknown): void {
  logStructured('error', 'request_failed', {
    request_id: req.requestId,
    method: req.method,
    path: req.path,
    ...serializeError(err),
  })
  res.status(500).json({ error: 'An unexpected error occurred' })
}
