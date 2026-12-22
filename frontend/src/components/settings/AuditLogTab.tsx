import React, { useEffect, useState } from 'react'
import { Btn, Card, CardHeader, EmptyState, Tag } from '../ui'
import { auditApi, hasApiUrl } from '../../lib/api'
import type { AuditLogPageDto } from '../../types'

const PAGE_SIZE = 25
const METADATA_PREVIEW_LENGTH = 120

const thStyle: React.CSSProperties = { fontSize: 10, fontWeight: 700, color: 'var(--text-3)', textAlign: 'left', padding: '10px 18px', borderBottom: '0.5px solid var(--border)', textTransform: 'uppercase', letterSpacing: '0.07em', whiteSpace: 'nowrap' }
const tdStyle: React.CSSProperties = { padding: '9px 18px', fontSize: 12, verticalAlign: 'top' }

function previewMetadata(metadata: Record<string, unknown> | null): string {
  if (!metadata || Object.keys(metadata).length === 0) return '—'
  const json = JSON.stringify(metadata)
  return json.length > METADATA_PREVIEW_LENGTH ? `${json.slice(0, METADATA_PREVIEW_LENGTH)}…` : json
}

export function AuditLogTab({ token }: { token: string | null }) {
  const [page, setPage] = useState(0)
  const [data, setData] = useState<AuditLogPageDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    let cancelled = false
    setLoading(true)
    auditApi.list(token, { page: page + 1, limit: PAGE_SIZE })
      .then((res) => { if (!cancelled) { setData(res); setError(null) } })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load audit log') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [token, page, reloadKey])

  if (!hasApiUrl()) {
    return <Card><EmptyState icon="📜" title="Backend not configured" sub="Set VITE_API_BASE_URL to view the audit log." /></Card>
  }

  const total = data?.total ?? 0
  const items = data?.data ?? []
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const first = total === 0 ? 0 : page * PAGE_SIZE + 1
  const last = Math.min(total, (page + 1) * PAGE_SIZE)

  return (
    <Card style={{ overflow: 'hidden' }}>
      <CardHeader
        title="Audit log"
        subtitle="Insert-only trail of logins, user changes, settings, model switches, exports and erasures"
        right={<Btn size="sm" onClick={() => setReloadKey(k => k + 1)} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</Btn>}
      />
      {error && (
        <div style={{ margin: '12px 18px', padding: '10px 12px', background: 'var(--red-dim)', borderRadius: 'var(--r-sm)', fontSize: 12, color: 'var(--red)' }}>{error}</div>
      )}
      {!error && items.length === 0 ? (
        <EmptyState icon="📜" title={loading ? 'Loading…' : 'No audit entries'} />
      ) : (
        <div className="data-table-wrap">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>{['Time', 'Actor', 'Action', 'Target', 'IP', 'Details'].map(h => <th key={h} style={thStyle}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {items.map((e, i) => (
                <tr key={e.id} style={{ borderBottom: i < items.length - 1 ? '0.5px solid var(--border)' : 'none' }}>
                  <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>{new Date(e.at).toLocaleString()}</td>
                  <td style={tdStyle}>
                    <div>{e.actor_email ?? e.actor_type}</div>
                    {e.actor_user_id && <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-3)' }}>{String(e.actor_user_id).slice(0, 8)}…</div>}
                  </td>
                  <td style={tdStyle}><Tag color="var(--blue)">{e.action}</Tag></td>
                  <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                    {e.target_type ?? '—'}{e.target_id ? ` · ${String(e.target_id).slice(0, 8)}…` : ''}
                  </td>
                  <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-3)' }}>{e.ip ?? '—'}</td>
                  <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-3)', maxWidth: 320, wordBreak: 'break-all' }} title={e.metadata ? JSON.stringify(e.metadata, null, 2) : undefined}>
                    {previewMetadata(e.metadata)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 18px', borderTop: '0.5px solid var(--border)', fontSize: 12, color: 'var(--text-3)' }}>
        <span>{total === 0 ? 'No entries' : `Showing ${first}–${last} of ${total}`}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Btn size="sm" onClick={() => setPage(p => Math.max(0, p - 1))} disabled={loading || page === 0}>← Prev</Btn>
          <span style={{ fontFamily: 'var(--font-mono)' }}>{page + 1} / {totalPages}</span>
          <Btn size="sm" onClick={() => setPage(p => p + 1)} disabled={loading || page + 1 >= totalPages}>Next →</Btn>
        </div>
      </div>
    </Card>
  )
}
