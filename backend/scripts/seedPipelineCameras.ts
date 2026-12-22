/**
 * Idempotent seed: canonical zone "Nagah Room" + two active RTSP cameras (fixed UUIDs).
 * After upserting, reassigns all cameras/violations to that zone and deletes every other zone
 * so the database has exactly one zone (no duplicate zone rows for this deployment).
 *
 * Prerequisites: same Postgres env as the backend (`DATABASE_URL` or POSTGRES_*),
 * migrations applied, RLS/pool user allowed to INSERT/UPDATE/DELETE on `zone`, `camera`, `violation`.
 *
 * Run from the backend directory:
 *   npm run seed:pipeline-cameras
 *
 * Optional env overrides (no default credentials in repo — set explicitly for your NVR):
 *   SEED_RTSP_CAMERA_1, SEED_RTSP_CAMERA_2
 * If unset, seeds use non-routable placeholder RTSP URLs (replace before production use).
 */
import 'dotenv/config'

import pool from '../src/config/db.js'

const PLACEHOLDER_RTSP = 'rtsp://127.0.0.1:554/placeholder-replace-me'

const ZONE_ID = '00000000-0000-4000-a001-000000000001'
const CAMERAS: { id: string; name: string; url: string }[] = [
  {
    id: '00000000-0000-4000-a002-000000000001',
    name: 'Camera 01',
    url: process.env.SEED_RTSP_CAMERA_1?.trim() || PLACEHOLDER_RTSP,
  },
  {
    id: '00000000-0000-4000-a002-000000000002',
    name: 'Camera 02',
    url: process.env.SEED_RTSP_CAMERA_2?.trim() || PLACEHOLDER_RTSP,
  },
]

const REQUIRED_PPE = ['helmet', 'vest']
const ZONE_NAME = 'Nagah Room'
const ZONE_DESCRIPTION = 'Single production PPE zone (pipeline seed; other zones removed on seed).'

async function seed(): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    await client.query(
      `INSERT INTO zone (id, name, description, required_ppe, is_active)
       VALUES ($1::uuid, $2, $3, $4::text[], true)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         required_ppe = EXCLUDED.required_ppe,
         is_active = true`,
      [ZONE_ID, ZONE_NAME, ZONE_DESCRIPTION, REQUIRED_PPE],
    )

    for (const cam of CAMERAS) {
      await client.query(
        `INSERT INTO camera (id, zone_id, name, rtsp_url, inference_fps, detection_confidence, status)
         VALUES ($1::uuid, $2::uuid, $3, $4, 2, 0.35, 'active')
         ON CONFLICT (id) DO UPDATE SET
           zone_id = EXCLUDED.zone_id,
           name = EXCLUDED.name,
           rtsp_url = EXCLUDED.rtsp_url,
           inference_fps = EXCLUDED.inference_fps,
           detection_confidence = EXCLUDED.detection_confidence,
           status = 'active'`,
        [cam.id, ZONE_ID, cam.name, cam.url],
      )
    }

    const { rowCount: violationsMoved } = await client.query(
      `UPDATE violation
       SET zone_id = $1::uuid
       WHERE zone_id IS DISTINCT FROM $1::uuid`,
      [ZONE_ID],
    )
    const { rowCount: camerasMoved } = await client.query(
      `UPDATE camera
       SET zone_id = $1::uuid
       WHERE zone_id IS DISTINCT FROM $1::uuid`,
      [ZONE_ID],
    )
    const { rowCount: zonesDeleted } = await client.query(
      `DELETE FROM zone WHERE id IS DISTINCT FROM $1::uuid`,
      [ZONE_ID],
    )

    await client.query('COMMIT')
     
    console.log('Pipeline seed OK.')
     
    console.log(
      `  single zone: "${ZONE_NAME}" (${ZONE_ID}); violations reassigned=${violationsMoved ?? 0}, cameras reassigned=${camerasMoved ?? 0}, extra zones deleted=${zonesDeleted ?? 0}`,
    )
     
    console.log(`  zone_id=${ZONE_ID}`)
    for (const c of CAMERAS) {
       
      console.log(`  camera ${c.name} id=${c.id}`)
    }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

void seed()
  .catch((err: unknown) => {
     
    console.error('Seed failed:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
  .finally(() => {
    void pool.end()
  })
