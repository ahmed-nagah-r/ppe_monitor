import React, { useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router'
import Navbar from './components/layout/Navbar'
import DashboardPage from './app/dashboard/page'
import ViolationsPage from './app/violations/page'
import CamerasPage from './app/cameras/page'
import AnalyticsPage from './app/analytics/page'
import SettingsPage from './app/settings/page'
import ZonesPage from './app/zones/page'
import WorkerDetailPage from './app/workers/detail/page'
import VideoAnalysisPage from './app/video-analysis/page'
import LoginPage from './app/login/page'
import ResetPasswordPage from './app/reset-password/page'
import SetupAccountPage from './app/setup-account/page'
import { useAuth } from './lib/auth'
import { databaseStatusOf, fetchSystemStatus, type DatabaseStatus, type SystemStatus } from './lib/systemStatus'
import { getBackendHealthUrl } from './lib/api'

const STATUS_POLL_MS = 30_000

const demoPagesEnabled = import.meta.env.VITE_ENABLE_DEMO_PAGES === 'true'

type GuardState = { livePipelineReady: boolean | null; database: DatabaseStatus | null }

function Layout({ children, livePipelineReady, database }: { children: React.ReactNode } & GuardState) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden' }}>
      <Navbar livePipelineReady={livePipelineReady} database={database} />
      <main style={{ flex: 1, overflowY: 'auto', background: 'var(--bg-base)' }}>
        {children}
      </main>
    </div>
  )
}

function AuthGuard({ children }: { children: (state: GuardState) => React.ReactNode }) {
  const { token } = useAuth()
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [livePipelineReady, setLivePipelineReady] = useState<boolean | null>(null)
  const [pipelineStatus, setPipelineStatus] = useState<SystemStatus | null>(null)

  useEffect(() => {
    async function checkReadiness() {
      if (!token) return
      try {
        const healthUrl = getBackendHealthUrl()
        if (!healthUrl) {
          throw new Error('VITE_API_BASE_URL is not set — cannot reach backend')
        }
        const backendOk = await fetch(healthUrl).then((res) => res.ok)
        if (!backendOk) {
          throw new Error('Backend service is not ready')
        }
        const status = await fetchSystemStatus(token)
        setPipelineStatus(status)
        setLivePipelineReady(status.live_pipeline_ok)
        setReady(true)
        setError(null)
      } catch (err) {
        setReady(false)
        setError(err instanceof Error ? err.message : 'System readiness checks failed')
      }
    }
    void checkReadiness()
  }, [token])

  useEffect(() => {
    if (!ready || !token) return
    const timer = window.setInterval(() => {
      fetchSystemStatus(token)
        .then((status) => {
          setPipelineStatus(status)
          setLivePipelineReady(status.live_pipeline_ok)
        })
        .catch(() => setPipelineStatus(null))
    }, STATUS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [ready, token])

  if (!token) return <Navigate to="/login" replace />
  if (!ready) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
        <div style={{ maxWidth: 500, textAlign: 'center' }}>
          <h2 style={{ marginBottom: 8 }}>System readiness check</h2>
          <p style={{ color: 'var(--text-3)' }}>{error ?? 'Waiting for backend service to become ready...'}</p>
        </div>
      </div>
    )
  }
  return (
    <>
      {livePipelineReady === false && (
        <div
          style={{
            background: 'rgba(245, 158, 11, 0.15)',
            borderBottom: '1px solid rgba(245, 158, 11, 0.35)',
            color: '#f59e0b',
            padding: '10px 16px',
            fontSize: 13,
            textAlign: 'center',
          }}
        >
          <div>
            Live detection pipeline is unavailable. You can still review historical violations and analytics.
          </div>
          {pipelineStatus && (
            <div style={{ fontSize: 12, marginTop: 8, lineHeight: 1.45, maxWidth: 720, marginLeft: 'auto', marginRight: 'auto' }}>
              Inference reachability: <strong>{pipelineStatus.inference.ok ? 'yes' : 'no'}</strong>
              {' · '}
              Ingestion heartbeat (last 15s): <strong>{pipelineStatus.ingestion.ok ? 'yes' : 'no'}</strong>
              {' · '}
              Active cameras in a zone: <strong>{pipelineStatus.cameras.active_count}</strong>
              {' · '}
              RTSP connected: <strong>{pipelineStatus.cameras.connected_count ?? 0}</strong>
              {' · '}
              Pipeline idle: <strong>{pipelineStatus.ingestion.pipeline_idle ? 'yes' : 'no'}</strong>
              {' '}
              — inference, ingestion heartbeat, at least one connected camera, and pipeline not idle are required for Live. Start Redis, inference (port 8000), and ingestion with the same{' '}
              <code style={{ fontSize: 11 }}>PPE_INTERNAL_API_SECRET</code> as the backend; register each RTSP camera under a zone in Settings.
              {pipelineStatus.violation_dedupe ? (
                <>
                  {' '}
                  Active violation merge (server): exit timeout{' '}
                  <strong>{pipelineStatus.violation_dedupe.active_exit_timeout_sec ?? '—'}s</strong>, cluster Hamming max{' '}
                  <strong>{pipelineStatus.violation_dedupe.cluster_hamming_max ?? '—'}</strong>
                  {typeof pipelineStatus.violation_dedupe.same_camera_cluster_hamming_max === 'number' ? (
                    <>
                      , same-camera max <strong>{pipelineStatus.violation_dedupe.same_camera_cluster_hamming_max}</strong>
                    </>
                  ) : null}
                  {typeof pipelineStatus.violation_dedupe.reid_temporal_sec === 'number' &&
                  pipelineStatus.violation_dedupe.reid_temporal_sec > 0 ? (
                    <>
                      , cross-camera re-ID <strong>{pipelineStatus.violation_dedupe.reid_temporal_sec}s</strong> / Hamming{' '}
                      <strong>{pipelineStatus.violation_dedupe.reid_cluster_hamming_max ?? '—'}</strong>
                    </>
                  ) : null}
                  {pipelineStatus.violation_dedupe.merge_single_active_in_zone ? (
                    <> (single-occupant aggressive merge on)</>
                  ) : null}
                  .
                </>
              ) : null}
            </div>
          )}
        </div>
      )}
      {children({ livePipelineReady, database: databaseStatusOf(pipelineStatus) })}
    </>
  )
}

function Protected({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{(state) => <Layout {...state}>{children}</Layout>}</AuthGuard>
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        {/* Public auth routes */}
        <Route path="/login"          element={<LoginPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/setup-account"  element={<SetupAccountPage />} />

        {/* Protected app routes */}
        <Route path="/" element={<AuthGuard>{() => <Navigate to="/dashboard" replace />}</AuthGuard>} />
        <Route path="/dashboard"      element={<Protected><DashboardPage /></Protected>} />
        <Route path="/violations"     element={<Protected><ViolationsPage /></Protected>} />
        <Route path="/cameras"        element={<Protected><CamerasPage /></Protected>} />
        <Route path="/video-analysis" element={<Protected><VideoAnalysisPage /></Protected>} />
        <Route path="/analytics"      element={<Protected><AnalyticsPage /></Protected>} />
        <Route path="/zones"          element={<Protected><ZonesPage /></Protected>} />
        <Route path="/settings"       element={<Protected><SettingsPage /></Protected>} />
        {demoPagesEnabled && (
          <Route path="/workers/:id"  element={<Protected><WorkerDetailPage /></Protected>} />
        )}
        <Route path="*"               element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
