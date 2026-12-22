import React, { useEffect, useMemo, useState } from 'react'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge, Card, CardHeader, EmptyState, MetricCard, StatusDot, Tag, useToast } from '../../components/ui'
import { subscribeToViolationEvents } from '../../lib/realtime'
import { cameraApi, hasApiUrl, violationApi } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { resolveDisplayStatus } from '../../lib/cameraStatus'
import { displayPpe } from '../../lib/ppeLabels'
import type { CameraDto, ViolationAnalytics, ViolationDto } from '../../types'
import { useBreakpoint } from '../../lib/useBreakpoint'

function TooltipContent({ active, payload, label }: any) {
  if (!active || !payload?.length) return null
  return (
    <div style={{ background: 'var(--bg-card)', border: '0.5px solid var(--border-md)', borderRadius: 8, padding: '10px 14px', fontSize: 12 }}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>{label}</div>
      {payload.map((p: any) => (
        <div key={p.name} style={{ color: p.color, display: 'flex', gap: 8 }}>
          <span>{p.name}:</span>
          <strong style={{ fontFamily: 'var(--font-mono)' }}>{p.value}{p.name === 'compliance' ? '%' : ''}</strong>
        </div>
      ))}
    </div>
  )
}

export default function DashboardPage() {
  const { token } = useAuth()
  const { toast } = useToast()
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const [violations, setViolations] = useState<ViolationDto[]>([])
  const [analytics, setAnalytics] = useState<ViolationAnalytics | null>(null)
  const [cameras, setCameras] = useState<CameraDto[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      if (!hasApiUrl() || !token) {
        setLoadError('API is not configured')
        return
      }
      try {
        const [violationsResponse, analyticsResponse, camerasResponse] = await Promise.all([
          violationApi.list(token, 'limit=8&page=1'),
          violationApi.analytics(token, 7),
          cameraApi.list(token),
        ])
        if (cancelled) return
        setViolations(violationsResponse.data)
        setAnalytics(analyticsResponse)
        setCameras(camerasResponse)
        setLoadError(null)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : 'Failed to load dashboard'
        setLoadError(message)
        toast.error(message)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [token, toast])

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    return subscribeToViolationEvents((evt) => {
      const data = evt.data as Partial<ViolationDto>
      if (!data || typeof data.id !== 'string') return

      if (evt.type === 'violation.created') {
        const cameraName = typeof data.camera_name === 'string' ? data.camera_name : 'Unknown camera'
        const missing = Array.isArray(data.missing_ppe)
          ? (data.missing_ppe as string[]).map(displayPpe).join(', ')
          : ''
        toast.info('🚨 New PPE Violation', missing ? `${cameraName} · Missing: ${missing}` : cameraName)
        setViolations((prev) => {
          if (prev.some((v) => v.id === data.id)) return prev
          return [data as ViolationDto, ...prev].slice(0, 8)
        })
      } else if (evt.type === 'violation.updated') {
        // Merge media URLs without disturbing list ordering or adding rows.
        setViolations((prev) =>
          prev.map((v) => (v.id === data.id ? { ...v, ...(data as ViolationDto) } : v)),
        )
      }
    }, token)
  }, [token, toast])

  const openCount = useMemo(() => violations.filter((violation) => !violation.resolved_at).length, [violations])
  const connectedCams = useMemo(
    () => cameras.filter((camera) => resolveDisplayStatus(camera) === 'connected').length,
    [cameras],
  )
  const activeCams = useMemo(() => cameras.filter((camera) => camera.status === 'active').length, [cameras])
  const byDay = analytics?.by_day ?? []
  const compliance = analytics?.summary.compliance_rate ?? 0

  return (
    <div style={{ padding: isMobile ? '16px 16px' : '24px 28px', display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 20 }}>
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2,1fr)' : 'repeat(4, minmax(0,1fr))', gap: isMobile ? 10 : 14 }}>
        <MetricCard
          label="Overall Compliance" value={`${compliance}%`} delta="Last 7 days" deltaDir="neutral" accent="var(--blue)"
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>}
        />
        <MetricCard
          label="Active Violations" value={String(openCount)} delta="Requires attention" deltaDir={openCount > 0 ? 'down' : 'neutral'} accent={openCount > 0 ? 'var(--red)' : 'var(--green)'}
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>}
        />
        <MetricCard
          label="Cameras Connected"
          value={`${connectedCams}/${cameras.length}`}
          delta={cameras.length === 0 ? 'Add cameras in Settings' : `${activeCams} active · ${cameras.length - connectedCams} not streaming`}
          deltaDir="neutral"
          accent={connectedCams > 0 ? 'var(--green)' : 'var(--amber)'}
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>}
        />
        <MetricCard
          label="Detected Records" value={String(analytics?.summary.total ?? 0)} delta="Across API windows" deltaDir="neutral" accent="var(--text-1)"
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>}
        />
      </div>

      {loadError && (
        <Card>
          <EmptyState icon="⚠️" title="Dashboard is unavailable" sub={loadError} />
        </Card>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 340px', gap: 14 }}>
        <Card>
          <CardHeader
            title="Violations & Compliance Trend"
            subtitle="Last 7 days — API-backed"
          />
          <div style={{ padding: '16px 12px 12px' }}>
            <ResponsiveContainer width="100%" height={200}>
              <AreaChart data={byDay} margin={{ top: 5, right: 5, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="gRed" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#ef4444" stopOpacity={0.2}/>
                    <stop offset="95%" stopColor="#ef4444" stopOpacity={0}/>
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)" vertical={false}/>
                <XAxis dataKey="day" tick={{ fill: 'var(--text-3)', fontSize: 11 }} axisLine={false} tickLine={false}/>
                <YAxis tick={{ fill: 'var(--text-3)', fontSize: 11, fontFamily: 'var(--font-mono)' }} axisLine={false} tickLine={false}/>
                <Tooltip content={<TooltipContent />} />
                <Area type="monotone" dataKey="violations" name="violations" stroke="#ef4444" strokeWidth={2} fill="url(#gRed)" dot={{ r: 3, fill: '#ef4444' }}/>
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card>
          <CardHeader title="Violation Types" subtitle="Most recent page" />
          <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {violations.slice(0, 5).map((violation) => (
              <div key={violation.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, gap: 10 }}>
                <span style={{ color: 'var(--text-2)' }}>{violation.camera_name ?? 'Unknown camera'}</span>
                <span style={{ color: 'var(--red)' }}>{violation.missing_ppe.map(displayPpe).join(', ')}</span>
              </div>
            ))}
          </div>
        </Card>
      </div>

      <Card style={{ display: 'flex', flexDirection: 'column' }}>
        <CardHeader
          title="Live Violations Feed"
          subtitle="Real-time API/WebSocket updates"
          right={<Badge color="var(--red)" dimColor="var(--red-dim)"><StatusDot color="var(--red)" pulse />{openCount} Open</Badge>}
        />
        <div style={{ flex: 1, overflowY: 'auto', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 420 }}>
          {violations.map((violation) => (
            <div key={violation.id} style={{ background: 'var(--bg-input)', border: '0.5px solid var(--border)', borderRadius: 'var(--r)', padding: '11px 13px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>{violation.camera_name ?? 'Unknown camera'}</span>
                <Tag color={violation.resolved_at ? 'var(--green)' : 'var(--red)'}>{violation.resolved_at ? 'Resolved' : 'Open'}</Tag>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>{violation.missing_ppe.map(displayPpe).join(', ')}</div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}
