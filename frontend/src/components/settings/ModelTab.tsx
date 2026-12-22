import React, { useCallback, useEffect, useState } from 'react'
import { Badge, Btn, Card, CardHeader, EmptyState, Tag, useToast } from '../ui'
import { hasApiUrl, systemApi } from '../../lib/api'
import type { AvailableModelDto, ModelsStatusDto } from '../../types'
import { ConfirmModal } from './ConfirmModal'

const SHA_PREVIEW_LENGTH = 12

type PendingAction = { kind: 'activate'; filename: string } | { kind: 'rollback' }

const thStyle: React.CSSProperties = { fontSize: 10, fontWeight: 700, color: 'var(--text-3)', textAlign: 'left', padding: '10px 18px', borderBottom: '0.5px solid var(--border)', textTransform: 'uppercase', letterSpacing: '0.07em', whiteSpace: 'nowrap' }
const tdStyle: React.CSSProperties = { padding: '11px 18px', fontSize: 12 }

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function ModelTab({ token }: { token: string | null }) {
  const { toast } = useToast()
  const [status, setStatus] = useState<ModelsStatusDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!hasApiUrl() || !token) return
    setLoading(true)
    try {
      setStatus(await systemApi.models(token))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load models')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => { void load() }, [load])

  async function runPendingAction() {
    if (!pending || !token) return
    setBusy(true)
    try {
      const res = pending.kind === 'activate'
        ? await systemApi.activateModel(token, pending.filename)
        : await systemApi.rollbackModel(token)
      toast.success(pending.kind === 'activate' ? 'Model activated' : 'Rolled back', res.active?.filename)
      setPending(null)
      await load()
    } catch (err) {
      toast.error(pending.kind === 'activate' ? 'Activation failed' : 'Rollback failed', err instanceof Error ? err.message : undefined)
    } finally {
      setBusy(false)
    }
  }

  if (!hasApiUrl()) {
    return <Card><EmptyState icon="🧠" title="Backend not configured" sub="Set VITE_API_BASE_URL to manage detection models." /></Card>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <ActiveModelCard
        status={status}
        loading={loading}
        error={error}
        onRefresh={() => void load()}
        onRollback={() => setPending({ kind: 'rollback' })}
      />
      {status && (
        <AvailableModelsCard
          models={status.available?.files ?? []}
          activeFilename={status.active?.filename ?? null}
          persistedFilename={status.persisted?.filename ?? null}
          onActivate={(filename) => setPending({ kind: 'activate', filename })}
        />
      )}
      <ConfirmModal
        open={pending !== null}
        title={pending?.kind === 'rollback' ? 'Roll back model' : 'Activate model'}
        confirmLabel={pending?.kind === 'rollback' ? 'Roll back' : 'Activate'}
        variant={pending?.kind === 'rollback' ? 'danger' : 'primary'}
        busy={busy}
        onConfirm={() => void runPendingAction()}
        onClose={() => setPending(null)}
      >
        {pending?.kind === 'activate' ? (
          <>Switch live detection to <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-1)' }}>{pending.filename}</code>? Running cameras will use the new weights immediately, and the choice is persisted across restarts.</>
        ) : (
          <>Restore the previously active model? Running cameras will switch back immediately.</>
        )}
      </ConfirmModal>
    </div>
  )
}

function ActiveModelCard({ status, loading, error, onRefresh, onRollback }: {
  status: ModelsStatusDto | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  onRollback: () => void
}) {
  const active = status?.active ?? null
  const unmapped = active?.unmapped_classes ?? []
  return (
    <Card>
      <CardHeader
        title="Active detection model"
        subtitle="YOLO weights served by the inference service"
        right={
          <div style={{ display: 'flex', gap: 6 }}>
            <Btn size="sm" onClick={onRefresh} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</Btn>
            <Btn size="sm" variant="danger" onClick={onRollback} disabled={loading || !status?.inference_ok}>Roll back</Btn>
          </div>
        }
      />
      <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {error && (
          <div style={{ padding: '10px 12px', background: 'var(--red-dim)', borderRadius: 'var(--r-sm)', fontSize: 12, color: 'var(--red)' }}>{error}</div>
        )}
        {!status && !error && <div style={{ fontSize: 13, color: 'var(--text-3)' }}>Loading model status…</div>}
        {status && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, fontSize: 12, color: 'var(--text-3)' }}>
              <div>
                Inference:{' '}
                <Badge color={status.inference_ok ? 'var(--green)' : 'var(--red)'} dimColor={status.inference_ok ? 'var(--green-dim)' : 'var(--red-dim)'} size="sm">
                  {status.inference_ok ? 'Healthy' : 'Unreachable'}
                </Badge>
              </div>
              <div>Active: <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-1)' }}>{active?.filename ?? 'none'}</span>{active?.version ? ` (v${active.version})` : ''}</div>
              <div>Persisted choice: <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-1)' }}>{status.persisted?.filename ?? 'none'}</span></div>
            </div>
            {active && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 8 }}>Classes ({active.classes.length})</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {active.classes.map((c) => <Tag key={c} color={unmapped.includes(c) ? 'var(--amber)' : undefined}>{c}</Tag>)}
                </div>
              </div>
            )}
            {unmapped.length > 0 && (
              <div style={{ padding: '10px 12px', background: 'var(--amber-dim)', border: '0.5px solid rgba(245,158,11,0.35)', borderRadius: 'var(--r-sm)', fontSize: 12, color: 'var(--amber)', lineHeight: 1.6 }}>
                ⚠ These classes are not mapped to a PPE type and will be ignored: <strong>{unmapped.join(', ')}</strong>. Extend the inference class alias map to use them.
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  )
}

function AvailableModelsCard({ models, activeFilename, persistedFilename, onActivate }: {
  models: AvailableModelDto[]
  activeFilename: string | null
  persistedFilename: string | null
  onActivate: (filename: string) => void
}) {
  return (
    <Card style={{ overflow: 'hidden' }}>
      <CardHeader title="Available weights" subtitle={`${models.length} .pt file${models.length === 1 ? '' : 's'} in the weights folder`} />
      {models.length === 0 ? (
        <EmptyState icon="📦" title="No weights found" sub="Drop a .pt file into inference/weights/ and refresh." />
      ) : (
        <div className="data-table-wrap">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>{['File', 'Size', 'SHA-256', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {models.map((m, i) => {
                const isActive = m.filename === activeFilename
                return (
                  <tr key={m.filename} style={{ borderBottom: i < models.length - 1 ? '0.5px solid var(--border)' : 'none' }}>
                    <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{m.filename}</td>
                    <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)' }}>{formatBytes(m.size_bytes)}</td>
                    <td style={{ ...tdStyle, fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }} title={m.sha256}>{m.sha256.slice(0, SHA_PREVIEW_LENGTH)}</td>
                    <td style={tdStyle}>
                      <div style={{ display: 'flex', gap: 4 }}>
                        {isActive && <Badge color="var(--green)" dimColor="var(--green-dim)" size="sm">Active</Badge>}
                        {m.filename === persistedFilename && <Badge color="var(--blue)" dimColor="var(--blue-dim)" size="sm">Persisted</Badge>}
                      </div>
                    </td>
                    <td style={tdStyle}>
                      <Btn size="sm" variant="primary" onClick={() => onActivate(m.filename)} disabled={isActive}>Activate</Btn>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}
