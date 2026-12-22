import React, { useEffect, useMemo, useState } from 'react'
import { Card, CardHeader, EmptyState, StatusDot, Tag, useToast } from '../../components/ui'
import { cameraApi, hasApiUrl } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import {
  displayStatusColor,
  displayStatusLabel,
  mergeCameraUpdate,
  resolveDisplayStatus,
} from '../../lib/cameraStatus'
import { subscribeToViolationEvents } from '../../lib/realtime'
import type { CameraDto } from '../../types'
import { useBreakpoint } from '../../lib/useBreakpoint'

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 11, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</span>
      {children}
    </div>
  )
}

function CameraCard({ camera }: { camera: CameraDto }) {
  const status = resolveDisplayStatus(camera)
  return (
    <div
      style={{
        padding: 16,
        borderRadius: 'var(--r)',
        border: '0.5px solid var(--border)',
        background: 'var(--bg-card)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>
          {camera.name}
        </div>
        <StatusDot color={displayStatusColor(status)} />
      </div>
      <InfoRow label="Status">
        <span style={{ fontSize: 12, fontWeight: 600, color: displayStatusColor(status) }}>
          {displayStatusLabel(status)}
        </span>
      </InfoRow>
      <InfoRow label="Zone">
        <span style={{ fontSize: 12, color: 'var(--text-2)' }}>{camera.zone_name ?? '—'}</span>
      </InfoRow>
      <InfoRow label="FPS">
        <span style={{ fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--blue)' }}>{camera.inference_fps}</span>
      </InfoRow>
      {camera.connection_error && status !== 'connected' && (
        <div style={{ fontSize: 11, color: 'var(--red)', lineHeight: 1.4, wordBreak: 'break-word' }}>
          {camera.connection_error}
        </div>
      )}
    </div>
  )
}

export default function CamerasPage() {
  const { token } = useAuth()
  const { toast } = useToast()
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const isTablet = bp === 'tablet'
  const [cameras, setCameras] = useState<CameraDto[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      if (!hasApiUrl() || !token) {
        setLoadError('API is not configured')
        return
      }
      setLoading(true)
      try {
        const rows = await cameraApi.list(token)
        if (cancelled) return
        setCameras(rows)
        setLoadError(null)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : 'Failed to load cameras'
        setLoadError(message)
        toast.error(message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [token, toast])

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    return subscribeToViolationEvents((evt) => {
      if (evt.type !== 'camera.updated') return
      const updated = evt.data as CameraDto
      if (!updated?.id) return
      setCameras((prev) => mergeCameraUpdate(prev, updated))
    }, token)
  }, [token])

  const connectedCount = useMemo(
    () => cameras.filter((c) => resolveDisplayStatus(c) === 'connected').length,
    [cameras],
  )
  const activeCount = useMemo(() => cameras.filter((c) => c.status === 'active').length, [cameras])

  const gridCols = isMobile ? '1fr' : isTablet ? 'repeat(2, minmax(0, 1fr))' : 'repeat(3, minmax(0, 1fr))'

  return (
    <div className="page-inner-responsive" style={{ padding: isMobile ? 16 : '24px 28px', display: 'flex', flexDirection: 'column', gap: 20, maxWidth: '100%', overflowX: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: isMobile ? 20 : 22, fontWeight: 800, letterSpacing: '-0.02em' }}>Cameras</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 3 }}>
            {loading ? 'Loading…' : `${connectedCount} connected · ${activeCount} active · ${cameras.length} total`}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Tag color="var(--green)">{connectedCount} Connected</Tag>
          <Tag>{activeCount} Active</Tag>
          <Tag>{cameras.length - activeCount} Inactive</Tag>
        </div>
      </div>

      {loadError && (
        <Card>
          <EmptyState icon="⚠️" title="Unable to load camera data" sub={loadError} />
        </Card>
      )}

      {cameras.length === 0 && !loading ? (
        <Card>
          <EmptyState icon="📷" title="No cameras available" sub="Register cameras under Settings → Zones." />
        </Card>
      ) : (
        <>
          <div className="hide-desktop" style={{ display: 'grid', gridTemplateColumns: gridCols, gap: 12 }}>
            {cameras.map((camera) => (
              <CameraCard key={camera.id} camera={camera} />
            ))}
          </div>

          <Card className="hide-mobile" style={{ overflow: 'hidden' }}>
            <CardHeader title="All Cameras" subtitle={`${cameras.length} registered`} />
            <div className="data-table-wrap">
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    {['Name', 'Zone', 'FPS', 'Admin', 'Connection'].map((header) => (
                      <th
                        key={header}
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          color: 'var(--text-3)',
                          textAlign: 'left',
                          padding: '10px 22px',
                          borderBottom: '0.5px solid var(--border)',
                          textTransform: 'uppercase',
                          letterSpacing: '0.07em',
                        }}
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {cameras.map((camera, index) => {
                    const status = resolveDisplayStatus(camera)
                    return (
                      <tr
                        key={camera.id}
                        style={{
                          borderBottom: index < cameras.length - 1 ? '0.5px solid var(--border)' : 'none',
                        }}
                      >
                        <td style={{ padding: '11px 22px', fontWeight: 600, fontSize: 13 }}>{camera.name}</td>
                        <td style={{ padding: '11px 22px', fontSize: 12, color: 'var(--text-2)' }}>
                          {camera.zone_name ?? 'No zone'}
                        </td>
                        <td style={{ padding: '11px 22px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--blue)' }}>
                          {camera.inference_fps}
                        </td>
                        <td style={{ padding: '11px 22px', fontSize: 12 }}>{camera.status}</td>
                        <td style={{ padding: '11px 22px', fontSize: 12 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: displayStatusColor(status) }}>
                            <StatusDot color={displayStatusColor(status)} />
                            {displayStatusLabel(status)}
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
