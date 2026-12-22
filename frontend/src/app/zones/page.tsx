import React, { useState, useEffect } from 'react'
import { Card, CardHeader, Btn, Badge, TextInput, Textarea, Checkbox, EmptyState, useToast, Tag } from '../../components/ui'
import { hasApiUrl, zoneApi } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { PPE_SLUGS, displayPpe, ppeIcon, ppeColor, type PPESlug } from '../../lib/ppeLabels'
import { useBreakpoint } from '../../lib/useBreakpoint'
import { statusColor, statusDim } from '../../lib/utils'
import type { ZoneDto } from '../../types'

export default function ZonesPage() {
  const { token, user } = useAuth()
  const { toast } = useToast()
  const isAdmin = user?.role === 'admin'
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const [zones, setZones] = useState<ZoneDto[]>([])
  const [loading, setLoading] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [requiredPpe, setRequiredPpe] = useState<PPESlug[]>([])
  const [isActive, setIsActive] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    setLoading(true)
    zoneApi.list(token)
      .then(setZones)
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [token])

  function beginCreate() {
    setEditingId(null); setName(''); setDescription(''); setRequiredPpe([]); setIsActive(true)
  }

  function beginEdit(z: ZoneDto) {
    setEditingId(z.id); setName(z.name); setDescription(z.description ?? '')
    setRequiredPpe((z.required_ppe ?? []) as PPESlug[]); setIsActive(z.is_active)
  }

  function togglePpe(slug: PPESlug) {
    setRequiredPpe(cur => cur.includes(slug) ? cur.filter(x => x !== slug) : [...cur, slug])
  }

  async function save() {
    if (!hasApiUrl() || !token) {
      toast.error('Configure VITE_API_BASE_URL and sign in to manage zones')
      return
    }
    if (!name.trim()) { toast.error('Zone name is required'); return }
    setSaving(true)
    const body = { name: name.trim(), description: description.trim() || null, required_ppe: requiredPpe, is_active: isActive }
    try {
      if (editingId) {
        const updated = await zoneApi.update(token, editingId, body)
        setZones(z => z.map(x => x.id === editingId ? updated : x))
      } else {
        const created = await zoneApi.create(token, body)
        setZones(z => [created, ...z])
      }
      toast.success(editingId ? 'Zone updated' : 'Zone created')
      beginCreate()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save zone')
    } finally { setSaving(false) }
  }

  async function deleteZone(id: string) {
    try {
      if (hasApiUrl() && token) await zoneApi.remove(token, id)
      setZones(z => z.filter(x => x.id !== id))
      if (editingId === id) beginCreate()
      toast.success('Zone deleted')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete zone')
    }
  }

  return (
    <div style={{ padding: isMobile ? '16px' : '24px 28px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>Zones</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 3 }}>
            {isAdmin ? 'Manage safety zones and required PPE per zone.' : 'View safety zones and required PPE equipment.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Tag>{zones.filter(z => z.is_active).length} Active</Tag>
          <Tag>{zones.length} Total</Tag>
        </div>
      </div>

      {/* Create/Edit form — admin only */}
      {isAdmin && (
        <Card>
          <CardHeader title={editingId ? 'Edit Zone' : 'Create Zone'} subtitle="Configure zone name, description and required PPE" right={
            editingId ? <Btn size="sm" onClick={beginCreate}>+ New Zone</Btn> : null
          }/>
          <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
              <TextInput label="Zone Name" value={name} onChange={setName} placeholder="e.g. Welding Bay" />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Status</label>
                <Checkbox checked={isActive} onChange={setIsActive} label="Zone is active" />
              </div>
            </div>
            <Textarea label="Description" value={description} onChange={setDescription} placeholder="Optional zone description" rows={2} />

            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 10 }}>Required PPE</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                {PPE_SLUGS.map(slug => {
                  const sel = requiredPpe.includes(slug)
                  const c = ppeColor(slug)
                  return (
                    <button
                      key={slug} onClick={() => togglePpe(slug)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 7, padding: '7px 14px', borderRadius: 'var(--r-sm)',
                        border: `1px solid ${sel ? c.color + '66' : 'var(--border-md)'}`,
                        background: sel ? c.dim : 'var(--bg-input)',
                        color: sel ? c.color : 'var(--text-2)',
                        fontSize: 12, fontWeight: sel ? 600 : 400, cursor: 'pointer', transition: 'all 0.15s',
                      }}
                    >
                      <span>{ppeIcon(slug)}</span>{displayPpe(slug)}
                    </button>
                  )
                })}
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <Btn variant="primary" onClick={save} disabled={saving}>
                {saving ? 'Saving…' : editingId ? 'Update Zone' : 'Create Zone'}
              </Btn>
              {editingId && <Btn onClick={beginCreate}>Cancel</Btn>}
            </div>
          </div>
        </Card>
      )}

      {/* Zones table */}
      <Card style={{ overflow: 'hidden' }}>
        <CardHeader title="All Zones" subtitle={loading ? 'Loading…' : `${zones.length} zone(s) configured`} />
        {zones.length === 0 ? (
          <EmptyState icon="📍" title="No zones configured" sub="Create your first zone above" />
        ) : (
          <div className="data-table-wrap"><table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                {['Zone', 'Description', 'Required PPE', 'Status', ...(isAdmin ? ['Actions'] : [])].map(h => (
                  <th key={h} style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-3)', textAlign: 'left', padding: '10px 22px', borderBottom: '0.5px solid var(--border)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {zones.map((z, i) => (
                <tr key={z.id}
                  style={{ borderBottom: i < zones.length - 1 ? '0.5px solid var(--border)' : 'none' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}
                >
                  <td style={{ padding: '12px 22px', fontWeight: 700, fontSize: 13 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 16 }}>📍</span>{z.name}
                    </div>
                  </td>
                  <td style={{ padding: '12px 22px', fontSize: 12, color: 'var(--text-3)', maxWidth: 260 }}>
                    {z.description ?? <span style={{ fontStyle: 'italic' }}>No description</span>}
                  </td>
                  <td style={{ padding: '12px 22px' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                      {(z.required_ppe ?? []).length === 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--text-3)' }}>None</span>
                      ) : (
                        (z.required_ppe ?? []).map(p => {
                          const c = ppeColor(p)
                          return <Badge key={p} color={c.color} dimColor={c.dim} size="sm">{ppeIcon(p)} {displayPpe(p)}</Badge>
                        })
                      )}
                    </div>
                  </td>
                  <td style={{ padding: '12px 22px' }}>
                    <Badge color={z.is_active ? 'var(--green)' : 'var(--text-3)'} dimColor={z.is_active ? 'var(--green-dim)' : 'var(--bg-input)'} size="sm">
                      {z.is_active ? 'Active' : 'Inactive'}
                    </Badge>
                  </td>
                  {isAdmin && (
                    <td style={{ padding: '12px 22px' }}>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Btn size="sm" onClick={() => beginEdit(z)}>Edit</Btn>
                        <Btn size="sm" variant="danger" onClick={() => deleteZone(z.id)}>Delete</Btn>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Card>
    </div>
  )
}
