import './config/validateEnv.js'
import { logStructured } from './lib/logger.js'
import express, { Request, Response } from 'express'
import { createServer } from 'node:http'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import userRoutes from './routes/user.js'
import authRoutes from './routes/auth.js'
import zoneRoutes from './routes/zone.js'
import cameraRoutes from './routes/camera.js'
import violationRoutes from './routes/violation.js'
import webhookRoutes from './routes/webhook.js'
import systemRoutes from './routes/system.js'
import videoAnalysisRoutes from './routes/videoAnalysis.js'
import mediaRoutes from './routes/media.js'
import auditLogRoutes from './routes/auditLog.js'
import pool from './config/db.js'
import { runMigrations } from './db/migrate.js'
import swaggerUi from 'swagger-ui-express'
import swaggerJsdoc from 'swagger-jsdoc'
import { initializeRealtime } from './realtime/ws.js'
import { startSnapshotRetentionJob } from './jobs/snapshotRetention.js'
import { startViolationSessionExpiryJob } from './jobs/violationSessionExpiry.js'
import { requestIdMiddleware } from './middleware/requestId.js'
import { globalErrorHandler } from './middleware/errorHandler.js'
import { apiLimiter } from './middleware/rateLimit.js'
import { assertEncryptionConfigured } from './lib/dataEncryption.js'
import { webhookRepository } from './repositories/webhookRepository.js'
import { loadSessionRevocationsFromDb } from './services/userSessions.js'
import { startModelReconciler } from './services/inferenceModels.js'
import {
  backfillZoneDedupeGroupKeys,
  expireSessionsInInactiveZones,
  syncZoneActiveFromCameras,
} from './services/zoneLifecycle.js'

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value
}

function requirePositiveNumberEnv(name: string): number {
  const value = requireEnv(name)
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`)
  }
  return parsed
}

const swaggerServerUrl = requireEnv('SWAGGER_SERVER_URL')

const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'PPE Monitoring API',
      version: '1.0.0',
      description: 'API documentation for the PPE Monitoring system',
    },
    servers: [
      {
        url: swaggerServerUrl,
        description: 'Development server',
      },
    ],
  },
  apis: ['./src/routes/*.ts'], // Path to the API route files
};

const swaggerSpec = swaggerJsdoc(swaggerOptions);

const app = express()
const server = createServer(app)
const trustProxy = process.env.TRUST_PROXY?.trim()
if (trustProxy) {
  // Needed behind a reverse proxy so req.ip (rate limiting, audit) is the client, not the proxy.
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy)
}
const corsOrigins = requireEnv('CORS_ORIGINS')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

app.use(
  cors({
    origin: corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'X-Filename',
      'X-Analysis-Session',
    ],
  }),
)
app.use(requestIdMiddleware)
app.use(express.json())
app.use(cookieParser())

/** Liveness for orchestration (DB connectivity only). */
app.get('/api/health', async (_req: Request, res: Response) => {
  try {
    const client = await pool.connect()
    try {
      await client.query('SELECT 1')
    } finally {
      client.release()
    }
    res.json({
      ok: true,
      service: 'ppe-backend',
      uptime_sec: Math.round(process.uptime()),
    })
  } catch {
    res.status(503).json({ ok: false, service: 'ppe-backend' })
  }
})

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

app.use('/api', apiLimiter)

app.use('/api/auth', authRoutes)
app.use('/api/users', userRoutes)
app.use('/api/zones', zoneRoutes)
app.use('/api/cameras', cameraRoutes)
app.use('/api/violations', violationRoutes)
app.use('/api/webhooks', webhookRoutes)
app.use('/api/system', systemRoutes)
app.use('/api/video', videoAnalysisRoutes)
app.use('/api/media', mediaRoutes)
app.use('/api/audit-log', auditLogRoutes)

app.get('/', (_req: Request, res: Response) => {
  res.send('Hello World!')
})

app.use(globalErrorHandler)

const port = requirePositiveNumberEnv('PORT')

async function bootstrap(): Promise<void> {
  try {
    assertEncryptionConfigured()
    const client = await pool.connect()
    client.release()
    logStructured('info', 'database_connected')

    await runMigrations()
    logStructured('info', 'migrations_complete')

    const backfilled = await backfillZoneDedupeGroupKeys(pool)
    if (backfilled > 0) {
      logStructured('info', 'zone_dedupe_group_backfill', { count: backfilled })
    }
    const zoneSync = await syncZoneActiveFromCameras(pool)
    if (zoneSync.activated.length > 0 || zoneSync.deactivated.length > 0) {
      logStructured('info', 'zone_lifecycle_sync', zoneSync)
    }
    const expiredInactive = await expireSessionsInInactiveZones(pool)
    if (expiredInactive > 0) {
      logStructured('info', 'violation_sessions_expired_inactive_zones', { count: expiredInactive })
    }

    await loadSessionRevocationsFromDb(pool)
    const encryptedSecrets = await webhookRepository.encryptPlaintextSecrets(pool)
    if (encryptedSecrets > 0) {
      logStructured('info', 'webhook_secrets_encrypted', { count: encryptedSecrets })
    }

    initializeRealtime(server)
    startSnapshotRetentionJob()
    startViolationSessionExpiryJob(pool)
    startModelReconciler(pool)
    server.listen(port, '0.0.0.0', () => {
      logStructured('info', 'server_listen', { port, bind: '0.0.0.0' })
    })
  } catch (err) {
    logStructured('error', 'bootstrap_failed', {
      err: err instanceof Error ? err.message : String(err),
    })
    const errText = err instanceof Error ? `${err.message} ${String(err)}` : String(err)
    const hint = /timeout|ECHECKOUTTIMEOUT|ECONNREFUSED|ENOTFOUND|network|SSL/i.test(errText)
    if (hint) {
      logStructured('error', 'database_connection_hint', {
        hint: 'check that the postgres service is healthy and DATABASE_URL / DATABASE_SSL are correct',
      })
    }
    process.exit(1)
  }
}

bootstrap()
