import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Card, CardHeader, Badge, Btn, Tag, EmptyState, StatusDot, Modal, TextInput, SelectInput, useToast } from '../../components/ui'
import { timeAgo, violationLabel, violationColor, violationDim, violationIcon, statusColor } from '../../lib/utils'
import { hasApiUrl, violationApi } from '../../lib/api'
import { subscribeToViolationEvents } from '../../lib/realtime'
import { useAuth } from '../../lib/auth'
import { canResolveViolations } from '../../lib/violationAuth'
import { PPE_SLUGS, displayPpe, ppeColor, ppeIcon, isMissingPpe, type PPESlug } from '../../lib/ppeLabels'
import type { ViolationDto } from '../../types'
import { useBreakpoint } from '../../lib/useBreakpoint'
import { AuthedImage, AuthedVideo } from '../../components/ui/AuthedMedia'

const PAGE_LIMIT = 10

function escapeCsvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

export default function ViolationsPage() {
  const { token, user } = useAuth()
  const { toast } = useToast()
  const isAdmin = user?.role === 'admin'
  const canReview = canResolveViolations(user?.role)

  // Data state
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const [violations, setViolations] = useState<ViolationDto[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState(1)

  // Filters
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'resolved'>('all')
  const [typeFilters, setTypeFilters] = useState<PPESlug[]>([])
  const [dateFilter, setDateFilter] = useState('')
  const [snapshotLockFilter, setSnapshotLockFilter] = useState('all')

  // UI state
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [showTypeDropdown, setShowTypeDropdown] = useState(false)

  const refetchRef = useRef<() => void>(() => {})
  const selected = violations.find(v => v.id === selectedId) ?? null

  function pickPosterUrl(v: Pick<ViolationDto, 'thumbnail_url' | 'snapshot_url'>): string | undefined {
    return v.thumbnail_url || v.snapshot_url || undefined
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_LIMIT))

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 350)
    return () => clearTimeout(t)
  }, [search])

  // Reset page on filter change
  useEffect(() => { setPage(1) }, [debouncedSearch, statusFilter, typeFilters, dateFilter, snapshotLockFilter])

  const loadViolations = useCallback(async () => {
    setLoading(true)
    try {
      if (!hasApiUrl() || !token) {
        throw new Error('API is not configured')
      }
      const params = new URLSearchParams({ page: String(page), limit: String(PAGE_LIMIT) })
      if (debouncedSearch) params.set('q', debouncedSearch)
      if (statusFilter !== 'all') params.set('resolved', statusFilter === 'resolved' ? 'true' : 'false')
      for (const slug of typeFilters) params.append('missing_ppe', slug)
      if (snapshotLockFilter !== 'all') params.set('snapshot_locked', snapshotLockFilter === 'locked' ? 'true' : 'false')
      if (dateFilter) {
        const from = new Date(dateFilter); from.setHours(0,0,0,0)
        const to   = new Date(dateFilter); to.setHours(23,59,59,999)
        params.set('from', from.toISOString()); params.set('to', to.toISOString())
      }
      const result = await violationApi.list(token, params.toString())
      setViolations(result.data); setTotal(result.total)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load violations')
    } finally { setLoading(false) }
  }, [token, page, debouncedSearch, statusFilter, typeFilters, dateFilter, snapshotLockFilter])

  useEffect(() => { refetchRef.current = loadViolations }, [loadViolations])
  useEffect(() => { void loadViolations() }, [loadViolations])

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    return subscribeToViolationEvents((evt) => {
      const d = evt.data as Partial<ViolationDto>
      if (!d || typeof d.id !== 'string') return

      if (evt.type === 'violation.created') {
        const cam = typeof d.camera_name === 'string' ? d.camera_name : 'Unknown camera'
        const missing = Array.isArray(d.missing_ppe)
          ? (d.missing_ppe as string[]).map(displayPpe).join(', ')
          : ''
        toast.info('New PPE violation', missing ? `${cam} · Missing: ${missing}` : cam)
        refetchRef.current()
      } else if (evt.type === 'violation.updated') {
        // Merge media URLs in-place so the video player swaps in without
        // re-paginating or losing the operator's place in the list.
        setViolations((prev) =>
          prev.map((v) => (v.id === d.id ? { ...v, ...(d as ViolationDto) } : v)),
        )
      }
    }, token)
  }, [token])

  async function reviewSelected(status: 'confirmed' | 'dismissed') {
    if (!selected) return
    try {
      if (hasApiUrl() && token) {
        await violationApi.review(token, selected.id, { status })
      }
      toast.success(status === 'confirmed' ? 'Violation confirmed and resolved.' : 'Violation dismissed.')
      setSelectedId(null)
      void loadViolations()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed to review') }
  }

  async function toggleSnapshotLock(id: string, current: boolean) {
    if (!isAdmin) return
    try {
      if (hasApiUrl() && token) {
        await violationApi.setSnapshotLock(token, id, !current)
      }
      await loadViolations()
      toast.success(!current ? 'Snapshot locked.' : 'Snapshot unlocked.')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  async function exportCSV() {
    setExporting(true)
    try {
      if (!hasApiUrl() || !token) {
        throw new Error('API is not configured')
      }
      const all = (await violationApi.list(token, 'page=1&limit=5000')).data
      const header = ['id', 'detected_at', 'camera', 'zone', 'missing_ppe', 'confidence', 'resolved_at', 'snapshot_locked'].join(',')
      const rows = all.map(r => [
        escapeCsvCell(r.id),
        escapeCsvCell(r.detected_at),
        escapeCsvCell(r.camera_name ?? ''),
        escapeCsvCell(r.zone_name ?? ''),
        escapeCsvCell(r.missing_ppe.map(displayPpe).join('; ')),
        r.confidence != null ? String(Math.round(r.confidence * 100)) + '%' : '',
        escapeCsvCell(r.resolved_at ?? ''),
        String(Boolean(r.snapshot_locked)),
      ].join(','))
      const csv = [header, ...rows].join('\r\n')
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a'); a.href = url
      a.download = `violations-${new Date().toISOString().slice(0,10)}.csv`; a.click()
      URL.revokeObjectURL(url)
      toast.success(`Exported ${all.length} records`)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Export failed')
    } finally { setExporting(false) }
  }

  function toggleTypeFilter(slug: PPESlug) {
    setTypeFilters(cur => cur.includes(slug) ? cur.filter(s => s !== slug) : [...cur, slug])
  }

  const openCount = violations.filter(v => !v.resolved_at).length

  return (
    <div style={{ padding: isMobile ? '16px' : '24px 28px', display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>Violation Logs</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 3 }}>Detailed history with filtering, review workflow and CSV export</div>
        </div>
        <Btn variant="primary" onClick={exportCSV} disabled={exporting}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          {exporting ? 'Exporting…' : 'Export CSV'}
        </Btn>
      </div>

      {/* Stats bar */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2,1fr)' : 'repeat(4, minmax(0,1fr))', gap: 12 }}>
        {[
          { label: 'Total', val: total, color: 'var(--text-1)' },
          { label: 'Open', val: violations.filter(v => !v.resolved_at).length, color: 'var(--red)' },
          { label: 'Resolved', val: violations.filter(v => !!v.resolved_at).length, color: 'var(--green)' },
          { label: 'On this page', val: violations.length, color: 'var(--blue)' },
        ].map(s => (
          <Card key={s.label} style={{ padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 14 }}>
            <div style={{ fontSize: 26, fontWeight: 700, fontFamily: 'var(--font-mono)', color: s.color }}>{s.val}</div>
            <div style={{ fontSize: 12, color: 'var(--text-3)', fontWeight: 500 }}>{s.label}</div>
          </Card>
        ))}
      </div>

      {/* Filters */}
      <Card style={{ padding: '14px 20px' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr auto', gap: 12, alignItems: 'end' }}>
          {/* Search */}
          <div style={{ position: 'relative' }}>
            <svg style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)' }} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input
              value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search camera, zone…"
              style={{ width: '100%', background: 'var(--bg-input)', border: '0.5px solid var(--border)', borderRadius: 'var(--r-sm)', padding: '8px 10px 8px 30px', color: 'var(--text-1)', fontSize: 13, fontFamily: 'var(--font-ui)', outline: 'none' }}
            />
          </div>

          {/* Status */}
          <SelectInput
            value={statusFilter}
            onChange={v => setStatusFilter(v as 'all' | 'open' | 'resolved')}
            options={[{ value: 'all', label: 'All Statuses' }, { value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }]}
          />

          {/* Date */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Date</label>
            <input
              type="date" value={dateFilter} onChange={e => setDateFilter(e.target.value)}
              style={{ background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)', padding: '8px 12px', color: 'var(--text-1)', fontSize: 13, fontFamily: 'var(--font-ui)', outline: 'none', width: '100%' }}
            />
          </div>

          {/* PPE Type multi-select */}
          <div style={{ position: 'relative' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 5 }}>PPE Type</div>
            <button
              onClick={() => setShowTypeDropdown(s => !s)}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)',
                padding: '8px 12px', color: typeFilters.length ? 'var(--text-1)' : 'var(--text-3)', fontSize: 12, cursor: 'pointer',
              }}
            >
              <span>{typeFilters.length === 0 ? 'All types' : `${typeFilters.length} selected`}</span>
              <span style={{ fontSize: 10 }}>▾</span>
            </button>
            {showTypeDropdown && (
              <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100, background: 'var(--bg-card)', border: '0.5px solid var(--border-lg)', borderRadius: 'var(--r)', marginTop: 4, padding: '8px', boxShadow: '0 8px 24px rgba(0,0,0,0.3)' }}>
                {PPE_SLUGS.map(slug => {
                  const c = ppeColor(slug)
                  const sel = typeFilters.includes(slug)
                  return (
                    <button key={slug} onClick={() => toggleTypeFilter(slug)} style={{
                      display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '6px 8px',
                      borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 12,
                      background: sel ? c.dim : 'transparent', color: sel ? c.color : 'var(--text-2)', fontWeight: sel ? 600 : 400,
                    }}>
                      <span>{ppeIcon(slug)}</span>{displayPpe(slug)}
                      {sel && <span style={{ marginLeft: 'auto', fontSize: 10 }}>✓</span>}
                    </button>
                  )
                })}
                {typeFilters.length > 0 && (
                  <button onClick={() => { setTypeFilters([]); setShowTypeDropdown(false) }} style={{ width: '100%', padding: '5px', fontSize: 11, color: 'var(--text-3)', background: 'none', border: 'none', cursor: 'pointer', marginTop: 4, borderTop: '0.5px solid var(--border)' }}>
                    Clear all
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Snapshot lock filter */}
          <SelectInput
            value={snapshotLockFilter}
            onChange={setSnapshotLockFilter}
            options={[{ value: 'all', label: 'All Snapshots' }, { value: 'locked', label: 'Locked' }, { value: 'unlocked', label: 'Auto-prune' }]}
          />
        </div>
      </Card>

      {/* Table */}
      <Card style={{ overflow: 'hidden' }}>
        <div className="data-table-wrap"><table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              {['Type', 'Camera', 'Zone', 'Confidence', 'Time', 'Status', 'Snapshot', ...(canReview ? ['Action'] : [])].map(h => (
                <th key={h} style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-3)', textAlign: 'left', padding: '11px 18px', borderBottom: '0.5px solid var(--border)', textTransform: 'uppercase', letterSpacing: '0.07em', whiteSpace: 'nowrap' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading && violations.length === 0 && (
              <tr><td colSpan={8}><EmptyState icon="⏳" title="Loading violations…" /></td></tr>
            )}
            {!loading && violations.length === 0 && (
              <tr><td colSpan={8}><EmptyState icon="✅" title="No violations found" sub="Try adjusting your filters" /></td></tr>
            )}
            {violations.map((v, i) => {
              const mainType = v.missing_ppe[0] ?? 'helmet'
              const c = ppeColor(mainType)
              return (
                <tr key={v.id}
                  style={{ borderBottom: i < violations.length - 1 ? '0.5px solid var(--border)' : 'none', cursor: 'pointer', opacity: v.resolved_at ? 0.7 : 1 }}
                  onClick={() => setSelectedId(v.id)}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}
                >
                  <td style={{ padding: '11px 18px' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {v.missing_ppe.map(p => {
                        const pc = ppeColor(p)
                        return <Badge key={p} color={pc.color} dimColor={pc.dim} size="sm">{ppeIcon(p)} {displayPpe(p)}</Badge>
                      })}
                    </div>
                  </td>
                  <td style={{ padding: '11px 18px', fontSize: 13, fontWeight: 500 }}>{v.camera_name ?? 'Unknown'}</td>
                  <td style={{ padding: '11px 18px' }}><Tag>{v.zone_name ?? '—'}</Tag></td>
                  <td style={{ padding: '11px 18px', fontFamily: 'var(--font-mono)', fontSize: 13, color: 'var(--blue)', fontWeight: 600 }}>
                    {v.confidence != null ? `${Math.round(v.confidence * 100)}%` : 'N/A'}
                  </td>
                  <td style={{ padding: '11px 18px', fontSize: 12, color: 'var(--text-3)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                    {timeAgo(v.detected_at)}
                  </td>
                  <td style={{ padding: '11px 18px' }}>
                    {v.resolved_at
                      ? <Badge color="var(--green)" dimColor="var(--green-dim)" size="sm">Resolved</Badge>
                      : <Badge color="var(--red)" dimColor="var(--red-dim)" size="sm"><StatusDot color="var(--red)" pulse /> Open</Badge>
                    }
                  </td>
                  <td style={{ padding: '11px 18px' }}>
                    {isAdmin ? (
                      <button
                        onClick={e => { e.stopPropagation(); void toggleSnapshotLock(v.id, v.snapshot_locked) }}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 16 }}
                        title={v.snapshot_locked ? 'Locked — click to unlock' : 'Click to lock snapshot'}
                      >
                        {v.snapshot_locked ? '🔒' : '🔓'}
                      </button>
                    ) : (
                      <span style={{ fontSize: 14 }}>{v.snapshot_locked ? '🔒' : '🔓'}</span>
                    )}
                  </td>
                  {canReview && (
                    <td style={{ padding: '11px 18px' }}>
                      {!v.resolved_at && (
                        <Btn size="sm" variant="ghost" onClick={e => { e.stopPropagation(); setSelectedId(v.id) }}>Review</Btn>
                      )}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>

        </div>{/* end table-wrap */}
        {/* Pagination */}
        <div style={{ display: 'flex', alignItems: isMobile ? 'flex-start' : 'center', flexDirection: isMobile ? 'column' : 'row', justifyContent: 'space-between', padding: '12px 18px', borderTop: '0.5px solid var(--border)', gap: 8 }}>
          <div style={{ fontSize: 12, color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
            {loading ? 'Loading…' : `Page ${page} of ${totalPages} · ${total} total records`}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <Btn size="sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>← Prev</Btn>
            {Array.from({ length: Math.min(totalPages, 5) }, (_, i) => {
              const p = i + 1
              return (
                <button key={p} onClick={() => setPage(p)} style={{
                  padding: '4px 10px', borderRadius: 6, border: '0.5px solid var(--border)',
                  background: page === p ? 'var(--blue)' : 'transparent',
                  color: page === p ? '#fff' : 'var(--text-2)', fontSize: 11, cursor: 'pointer',
                }}>{p}</button>
              )
            })}
            <Btn size="sm" disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>Next →</Btn>
          </div>
        </div>
      </Card>

      {/* Violation Detail Modal */}
      <Modal open={!!selectedId} onClose={() => setSelectedId(null)} title={`Violation — ${selectedId?.slice(0,8)}…`} width={620}>
        {selected && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
            {/* Snapshot */}
            <div style={{
              aspectRatio: '16/9', borderRadius: 'var(--r)', overflow: 'hidden',
              background: 'linear-gradient(135deg, var(--red-dim), var(--bg-input))',
              display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative',
            }}>
              {selected.video_url ? (
                <AuthedVideo
                  src={selected.video_url}
                  controls
                  preload="metadata"
                  poster={pickPosterUrl(selected)}
                  playsInline
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : selected.snapshot_url ? (
                <>
                  <AuthedImage
                    src={selected.snapshot_url}
                    alt="Violation snapshot"
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                  <div
                    style={{
                      position: 'absolute',
                      bottom: 10,
                      left: 10,
                      background: 'rgba(0,0,0,0.7)',
                      borderRadius: 6,
                      padding: '4px 10px',
                      fontSize: 11,
                      color: '#fff',
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <StatusDot color="var(--blue)" pulse />
                    Video processing…
                  </div>
                </>
              ) : (
                <div style={{ textAlign: 'center', color: 'var(--text-3)' }}>
                  <div style={{ fontSize: 48, marginBottom: 8 }}>📷</div>
                  <div style={{ fontSize: 12 }}>No snapshot available</div>
                </div>
              )}
              {/* Confidence badge overlay */}
              {selected.confidence != null && (
                <div style={{ position: 'absolute', top: 10, right: 10, background: 'rgba(0,0,0,0.7)', borderRadius: 6, padding: '4px 10px', fontSize: 12, fontFamily: 'var(--font-mono)', color: '#fff', fontWeight: 700 }}>
                  {Math.round(selected.confidence * 100)}% conf
                </div>
              )}
            </div>

            {/* Details grid */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
              {[
                { label: 'Camera', value: selected.camera_name ?? 'Unknown' },
                { label: 'Zone', value: selected.zone_name ?? '—' },
                { label: 'Detected At', value: new Date(selected.detected_at).toLocaleString() },
                { label: 'Status', value: selected.resolved_at ? 'Resolved' : 'Open' },
                { label: 'Snapshot', value: selected.snapshot_locked ? '🔒 Locked' : '🔓 Auto-prune eligible' },
                { label: 'Expires At', value: selected.snapshot_expires_at ? new Date(selected.snapshot_expires_at).toLocaleDateString() : 'N/A' },
              ].map(item => (
                <div key={item.label}>
                  <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 4 }}>{item.label}</div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{item.value}</div>
                </div>
              ))}
            </div>

            {/* PPE Status grid */}
            <div>
              <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 10 }}>PPE Status</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 }}>
                {PPE_SLUGS.map(slug => {
                  const missing = isMissingPpe(selected.missing_ppe, slug)
                  const c = ppeColor(slug)
                  return (
                    <div key={slug} style={{
                      padding: '10px 8px', borderRadius: 'var(--r-sm)', textAlign: 'center',
                      border: `1px solid ${missing ? 'var(--red)44' : 'var(--green)44'}`,
                      background: missing ? 'var(--red-dim)' : 'var(--green-dim)',
                    }}>
                      <div style={{ fontSize: 20, marginBottom: 4 }}>{ppeIcon(slug)}</div>
                      <div style={{ fontSize: 10, fontWeight: 600, color: missing ? 'var(--red)' : 'var(--green)' }}>{missing ? 'Missing' : 'OK'}</div>
                      <div style={{ fontSize: 9, color: 'var(--text-3)', marginTop: 2 }}>{displayPpe(slug)}</div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Actions */}
            {canReview && !selected.resolved_at ? (
              <div style={{ display: 'flex', gap: 8, paddingTop: 8, borderTop: '0.5px solid var(--border)' }}>
                <Btn variant="primary" style={{ flex: 1, justifyContent: 'center' }} onClick={() => reviewSelected('confirmed')}>
                  ✓ Confirm Violation
                </Btn>
                <Btn variant="ghost" style={{ flex: 1, justifyContent: 'center' }} onClick={() => reviewSelected('dismissed')}>
                  ✕ Dismiss
                </Btn>
                {isAdmin && (
                  <Btn variant="ghost" onClick={() => toggleSnapshotLock(selected.id, selected.snapshot_locked)}>
                    {selected.snapshot_locked ? '🔓 Unlock' : '🔒 Lock'}
                  </Btn>
                )}
              </div>
            ) : canReview && selected.resolved_at ? (
              <div style={{ display: 'flex', gap: 8, paddingTop: 8, borderTop: '0.5px solid var(--border)' }}>
                <div style={{ flex: 1, padding: '10px', background: 'var(--green-dim)', borderRadius: 'var(--r-sm)', textAlign: 'center', fontSize: 13, color: 'var(--green)', fontWeight: 600 }}>
                  ✓ Resolved
                </div>
                {isAdmin && (
                  <Btn variant="ghost" onClick={() => toggleSnapshotLock(selected.id, selected.snapshot_locked)}>
                    {selected.snapshot_locked ? '🔓 Unlock' : '🔒 Lock'}
                  </Btn>
                )}
              </div>
            ) : (
              <div style={{ padding: '10px 12px', background: 'var(--bg-input)', borderRadius: 'var(--r-sm)', fontSize: 12, color: 'var(--text-3)' }}>
                Only administrators or supervisors (advisors) can confirm or dismiss violations.
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
