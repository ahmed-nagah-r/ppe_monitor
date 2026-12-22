import 'express-serve-static-core'

import type { JwtPayload } from '../middleware/auth.js'

declare module 'express-serve-static-core' {
  interface Request {
    /** Correlation id from {@link requestIdMiddleware} (client header or generated). */
    requestId?: string
    /** Set by `authenticate` (JWT) or the internal-secret service identity. */
    user?: JwtPayload
  }
}

export {}
