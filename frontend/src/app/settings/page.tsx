import React, { useState, useEffect } from 'react'
import { Card, CardHeader, Btn, Badge, Tabs, TextInput, Textarea, SelectInput, Checkbox, Modal, EmptyState, Tag, useToast } from '../../components/ui'
import {
  cameraApi,
  hasApiUrl,
  systemApi,
  userApi,
  webhookApi,
  zoneApi,
} from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { PPE_SLUGS, displayPpe, ppeIcon, ppeColor, type PPESlug } from '../../lib/ppeLabels'
import { useBreakpoint } from '../../lib/useBreakpoint'
import { downloadJson } from '../../lib/download'
import { ModelTab } from '../../components/settings/ModelTab'
import { AuditLogTab } from '../../components/settings/AuditLogTab'
import { ConfirmModal } from '../../components/settings/ConfirmModal'
import type { ZoneDto, CameraDto, ManagedUserDto, AlertWebhookDto } from '../../types'

type TabKey = 'ppe' | 'cameras' | 'users' | 'zones' | 'notifications' | 'model' | 'audit'

type UserAction = { kind: 'reset' | 'erase'; user: ManagedUserDto }

export default function SettingsPage() {
  const { token, user } = useAuth()
  const { toast } = useToast()
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const isAdmin = user?.role === 'admin'
  const [activeTab, setActiveTab] = useState<TabKey>('ppe')

  const [zones, setZones] = useState<ZoneDto[]>([])
  const [editingZoneId, setEditingZoneId] = useState<string | null>(null)
  const [zoneName, setZoneName] = useState('')
  const [zoneDesc, setZoneDesc] = useState('')
  const [zonePpe, setZonePpe] = useState<PPESlug[]>([])
  const [zoneActive, setZoneActive] = useState(true)

  const [cameras, setCameras] = useState<CameraDto[]>([])
  const [editingCamId, setEditingCamId] = useState<string | null>(null)
  const [camName, setCamName] = useState('')
  const [camRtsp, setCamRtsp] = useState('')
  const [camZone, setCamZone] = useState('')
  const [camFps, setCamFps] = useState('1')
  const [camThreshold, setCamThreshold] = useState('')

  const [globalConfidence, setGlobalConfidence] = useState<number>(0.35)
  const [globalConfidenceInput, setGlobalConfidenceInput] = useState<string>('0.35')
  const [globalConfidenceUpdatedAt, setGlobalConfidenceUpdatedAt] = useState<string | null>(null)
  const [savingGlobalConfidence, setSavingGlobalConfidence] = useState(false)

  const [users, setUsers] = useState<ManagedUserDto[]>([])
  const [inviteName, setInviteName] = useState('')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'supervisor' | 'admin'>('supervisor')
  const [loadingInvite, setLoadingInvite] = useState(false)
  const [userAction, setUserAction] = useState<UserAction | null>(null)
  const [userActionBusy, setUserActionBusy] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)

  const [ppeZoneId, setPpeZoneId] = useState('')
  const [ppeRules, setPpeRules] = useState<PPESlug[]>([])

  const [webhooks, setWebhooks] = useState<AlertWebhookDto[]>([])
  const [editingWhId, setEditingWhId] = useState<string | null>(null)
  const [whName, setWhName] = useState('')
  const [whUrl, setWhUrl] = useState('')
  const [whSecret, setWhSecret] = useState('')

  useEffect(() => {
    if (!hasApiUrl() || !token) return
    zoneApi.list(token).then(setZones).catch(() => {})
    cameraApi.list(token).then(setCameras).catch(() => {})
    userApi.list(token).then(setUsers).catch(() => {})
    webhookApi.list(token).then(setWebhooks).catch(() => {})
    systemApi.confidenceMin(token)
      .then((res) => {
        const value = Number(res?.value)
        if (Number.isFinite(value)) {
          setGlobalConfidence(value)
          setGlobalConfidenceInput(value.toFixed(2))
          setGlobalConfidenceUpdatedAt(res?.updated_at ?? null)
        }
      })
      .catch(() => {})
  }, [token])

  async function saveGlobalConfidence() {
    const parsed = Number(globalConfidenceInput)
    if (!Number.isFinite(parsed) || parsed < 0.05 || parsed > 1.0) {
      toast.error('Detection threshold must be between 0.05 and 1.0')
      return
    }
    setSavingGlobalConfidence(true)
    try {
      if (hasApiUrl() && token) {
        const res = await systemApi.setConfidenceMin(token, parsed)
        const value = Number(res?.value)
        if (Number.isFinite(value)) {
          setGlobalConfidence(value)
          setGlobalConfidenceInput(value.toFixed(2))
          setGlobalConfidenceUpdatedAt(res?.updated_at ?? null)
        }
      } else {
        setGlobalConfidence(parsed)
        setGlobalConfidenceInput(parsed.toFixed(2))
      }
      toast.success('Detection threshold updated')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update threshold')
    } finally {
      setSavingGlobalConfidence(false)
    }
  }

  const selectedZone = zones.find(z => z.id === ppeZoneId)
  useEffect(() => {
    if (selectedZone) setPpeRules((selectedZone.required_ppe ?? []) as PPESlug[])
    else setPpeRules([])
  }, [ppeZoneId])

  async function savePpeRules() {
    if (!ppeZoneId) { toast.error('Select a zone first'); return }
    try {
      if (hasApiUrl() && token) await zoneApi.update(token, ppeZoneId, { required_ppe: ppeRules })
      setZones(zs => zs.map(z => z.id === ppeZoneId ? { ...z, required_ppe: ppeRules } : z))
      toast.success('PPE rules updated')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  function beginCreateZone() { setEditingZoneId(null); setZoneName(''); setZoneDesc(''); setZonePpe([]); setZoneActive(true) }
  function beginEditZone(z: ZoneDto) { setEditingZoneId(z.id); setZoneName(z.name); setZoneDesc(z.description ?? ''); setZonePpe((z.required_ppe ?? []) as PPESlug[]); setZoneActive(z.is_active) }
  async function saveZone() {
    if (!zoneName.trim()) { toast.error('Zone name required'); return }
    const body = { name: zoneName.trim(), description: zoneDesc.trim() || null, required_ppe: zonePpe, is_active: zoneActive }
    try {
      if (hasApiUrl() && token) {
        if (editingZoneId) { const u = await zoneApi.update(token, editingZoneId, body); setZones(zs => zs.map(z => z.id === editingZoneId ? u : z)) }
        else { const c = await zoneApi.create(token, body); setZones(zs => [c, ...zs]) }
      } else {
        if (editingZoneId) setZones(zs => zs.map(z => z.id === editingZoneId ? { ...z, ...body } : z))
        else setZones(zs => [{ id: 'z' + Date.now(), ...body, required_ppe: zonePpe, description: zoneDesc || null, created_at: '' }, ...zs])
      }
      toast.success(editingZoneId ? 'Zone updated' : 'Zone created'); beginCreateZone()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }
  async function deleteZone(id: string) {
    try {
      if (hasApiUrl() && token) await zoneApi.remove(token, id)
      setZones(zs => zs.filter(z => z.id !== id)); if (editingZoneId === id) beginCreateZone()
      toast.success('Zone deleted')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  function beginCreateCam() {
    setEditingCamId(null); setCamName(''); setCamRtsp(''); setCamZone(''); setCamFps('1'); setCamThreshold('')
  }
  function beginEditCam(c: CameraDto) {
    setEditingCamId(c.id); setCamName(c.name); setCamRtsp(c.rtsp_url ?? ''); setCamZone(c.zone_id ?? ''); setCamFps(String(c.inference_fps)); setCamThreshold(c.detection_confidence != null ? c.detection_confidence.toString() : '')
  }
  async function saveCam() {
    if (!camName.trim()) { toast.error('Camera name required'); return }
    const trimmedThreshold = camThreshold.trim()
    let detectionConfidence: number | null = null
    if (trimmedThreshold !== '') {
      const parsed = Number(trimmedThreshold)
      if (!Number.isFinite(parsed) || parsed < 0.05 || parsed > 1.0) {
        toast.error('Confidence threshold must be between 0.05 and 1.0')
        return
      }
      detectionConfidence = parsed
    }
    const body = {
      name: camName.trim(),
      rtsp_url: camRtsp || null,
      zone_id: camZone || null,
      inference_fps: parseInt(camFps) || 1,
      detection_confidence: detectionConfidence,
    }
    try {
      if (hasApiUrl() && token) {
        if (editingCamId) { const u = await cameraApi.update(token, editingCamId, body); setCameras(cs => cs.map(c => c.id === editingCamId ? u : c)) }
        else { const c = await cameraApi.create(token, body); setCameras(cs => [c, ...cs]) }
      } else {
        const zone = zones.find(z => z.id === camZone)
        if (editingCamId) setCameras(cs => cs.map(c => c.id === editingCamId ? { ...c, ...body, zone_name: zone?.name ?? null, status: c.status } : c))
        else setCameras(cs => [{ id: 'cam_' + Date.now(), ...body, zone_name: zone?.name ?? null, status: 'active', created_at: '' }, ...cs])
      }
      toast.success(editingCamId ? 'Camera updated' : 'Camera added'); beginCreateCam()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }
  async function deleteCam(id: string) {
    try {
      if (hasApiUrl() && token) await cameraApi.remove(token, id)
      setCameras(cs => cs.filter(c => c.id !== id)); toast.success('Camera removed')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  async function inviteUser() {
    if (!inviteName.trim() || !inviteEmail.trim()) { toast.error('Name and email required'); return }
    setLoadingInvite(true)
    try {
      if (hasApiUrl() && token) {
        const u = await userApi.invite(token, { full_name: inviteName, email: inviteEmail, role: inviteRole })
        setUsers(us => [u, ...us])
      } else {
        setUsers(us => [{ id: 'u' + Date.now(), full_name: inviteName, email: inviteEmail, role: inviteRole, is_active: true, force_password_change: true, created_at: new Date().toISOString() }, ...us])
      }
      toast.success('User invited'); setInviteName(''); setInviteEmail('')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed')
    } finally { setLoadingInvite(false) }
  }
  async function toggleUserActive(u: ManagedUserDto) {
    try {
      if (hasApiUrl() && token) await userApi.setActive(token, u.id, !u.is_active)
      setUsers(us => us.map(x => x.id === u.id ? { ...x, is_active: !u.is_active } : x))
      toast.success(u.is_active ? 'User deactivated' : 'User activated')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  async function resendUserInvite(u: ManagedUserDto) {
    if (!token) return
    setBusyUserId(u.id)
    try {
      const res = await userApi.resendInvite(token, u.id)
      toast.success('Setup email sent', res?.message)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed to resend invite')
    } finally { setBusyUserId(null) }
  }
  async function exportUserData(u: ManagedUserDto) {
    if (!token) return
    setBusyUserId(u.id)
    try {
      const data = await userApi.exportData(token, u.id)
      downloadJson(`user-${u.id}-export-${new Date().toISOString().slice(0, 10)}.json`, data)
      toast.success('Export downloaded')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Export failed')
    } finally { setBusyUserId(null) }
  }
  async function confirmUserAction() {
    if (!userAction || !token) return
    const { kind, user: target } = userAction
    setUserActionBusy(true)
    try {
      const res = kind === 'reset'
        ? await userApi.resetPassword(token, target.id)
        : await userApi.erase(token, target.id)
      toast.success(kind === 'reset' ? 'Temporary password emailed' : 'Personal data erased', res?.message)
      if (kind === 'erase') setUsers(await userApi.list(token))
      setUserAction(null)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed')
    } finally { setUserActionBusy(false) }
  }

  function beginCreateWh() { setEditingWhId(null); setWhName(''); setWhUrl(''); setWhSecret('') }
  function beginEditWh(w: AlertWebhookDto) { setEditingWhId(w.id); setWhName(w.name); setWhUrl(w.url); setWhSecret('') }
  async function saveWh() {
    if (!whName.trim() || !whUrl.trim()) { toast.error('Name and URL required'); return }
    const body = { name: whName.trim(), url: whUrl.trim(), secret: whSecret.trim() || null, is_active: true }
    try {
      if (hasApiUrl() && token) {
        if (editingWhId) { const u = await webhookApi.patch(token, editingWhId, body); setWebhooks(ws => ws.map(w => w.id === editingWhId ? u : w)) }
        else { const w = await webhookApi.create(token, body); setWebhooks(ws => [w, ...ws]) }
      } else {
        if (editingWhId) setWebhooks(ws => ws.map(w => w.id === editingWhId ? { ...w, ...body } : w))
        else setWebhooks(ws => [{ id: 'wh' + Date.now(), name: body.name, url: body.url, is_active: body.is_active, created_at: '' }, ...ws])
      }
      toast.success(editingWhId ? 'Webhook updated' : 'Webhook created'); beginCreateWh()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }
  async function toggleWh(w: AlertWebhookDto) {
    try {
      if (hasApiUrl() && token) await webhookApi.patch(token, w.id, { is_active: !w.is_active })
      setWebhooks(ws => ws.map(x => x.id === w.id ? { ...x, is_active: !w.is_active } : x))
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }
  async function deleteWh(id: string) {
    try {
      if (hasApiUrl() && token) await webhookApi.remove(token, id)
      setWebhooks(ws => ws.filter(w => w.id !== id)); toast.success('Webhook removed')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Failed') }
  }

  if (!isAdmin) {
    return (
      <div style={{ padding: isMobile ? '16px' : '24px 28px' }}>
        <Card><EmptyState icon="🔒" title="Admin access required" sub="Only administrators can access settings." /></Card>
      </div>
    )
  }

  const tabs = [
    { key: 'ppe',           label: 'PPE Rules',  icon: <span>🦺</span> },
    { key: 'cameras',       label: 'Cameras',    icon: <span>📷</span> },
    { key: 'users',         label: 'Users',      icon: <span>👥</span> },
    { key: 'zones',         label: 'Zones',      icon: <span>📍</span> },
    { key: 'notifications', label: 'Webhooks',   icon: <span>🔔</span> },
    { key: 'model',         label: 'Model',      icon: <span>🧠</span> },
    { key: 'audit',         label: 'Audit log',  icon: <span>📜</span> },
  ]

  const thStyle: React.CSSProperties = { fontSize: 10, fontWeight: 700, color: 'var(--text-3)', textAlign: 'left', padding: '10px 18px', borderBottom: '0.5px solid var(--border)', textTransform: 'uppercase', letterSpacing: '0.07em', whiteSpace: 'nowrap' }

  return (
    <div style={{ padding: isMobile ? '16px' : '24px 28px', display: 'flex', flexDirection: 'column', gap: 20 }}>

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ width: 48, height: 48, borderRadius: 12, background: 'var(--blue-dim)', border: '1px solid rgba(59,130,246,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--blue)" strokeWidth="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </div>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>Settings</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 3 }}>Configure system preferences, cameras, users and alerts</div>
        </div>
      </div>

      <Tabs tabs={tabs} active={activeTab} onChange={k => setActiveTab(k as TabKey)} />

      {/* ── PPE Rules ───────────────────────────────────────── */}
      {activeTab === 'ppe' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Card>
          <CardHeader
            title="Detection threshold"
            subtitle="Global YOLO confidence floor. Per-camera overrides take precedence."
          />
          <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12, alignItems: 'end' }}>
              <TextInput
                label="confidence_min (0.05–1.0)"
                value={globalConfidenceInput}
                onChange={setGlobalConfidenceInput}
                placeholder="0.35"
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn variant="primary" onClick={saveGlobalConfidence} disabled={savingGlobalConfidence}>
                  {savingGlobalConfidence ? 'Saving…' : 'Save threshold'}
                </Btn>
              </div>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
              Current value: <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-1)' }}>{globalConfidence.toFixed(2)}</span>
              {globalConfidenceUpdatedAt && (
                <> · last updated {new Date(globalConfidenceUpdatedAt).toLocaleString()}</>
              )}
            </div>
          </div>
        </Card>
        <Card>
          <CardHeader title="PPE Rules per Zone" subtitle="Define which PPE items are required in each zone" />
          <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 18 }}>
            <SelectInput label="Select Zone" value={ppeZoneId} onChange={setPpeZoneId}
              options={[{ value: '', label: '— Select a zone —' }, ...zones.map(z => ({ value: z.id, label: z.name }))]}
            />
            {ppeZoneId ? (
              <>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 12 }}>Required PPE for: {selectedZone?.name}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                    {PPE_SLUGS.map(slug => {
                      const sel = ppeRules.includes(slug)
                      const c = ppeColor(slug)
                      return (
                        <button key={slug} onClick={() => setPpeRules(r => r.includes(slug) ? r.filter(x => x !== slug) : [...r, slug])}
                          style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px', borderRadius: 'var(--r-sm)', border: `1px solid ${sel ? c.color + '66' : 'var(--border-md)'}`, background: sel ? c.dim : 'var(--bg-input)', color: sel ? c.color : 'var(--text-2)', fontSize: 13, fontWeight: sel ? 600 : 400, cursor: 'pointer' }}>
                          <span style={{ fontSize: 18 }}>{ppeIcon(slug)}</span>{displayPpe(slug)}
                          {sel && <span style={{ marginLeft: 4, fontSize: 11 }}>✓</span>}
                        </button>
                      )
                    })}
                  </div>
                </div>
                <Btn variant="primary" onClick={savePpeRules}>Save PPE Rules</Btn>
              </>
            ) : (
              <div style={{ color: 'var(--text-3)', fontSize: 13, textAlign: 'center', padding: '20px 0' }}>Select a zone above to configure its required PPE</div>
            )}
          </div>
        </Card>
        </div>
      )}

      {/* ── Cameras ─────────────────────────────────────────── */}
      {activeTab === 'cameras' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card>
            <CardHeader title={editingCamId ? 'Edit Camera' : 'Add Camera'} subtitle="Register RTSP cameras and assign to zones"
              right={editingCamId ? <Btn size="sm" onClick={beginCreateCam}>+ New</Btn> : null} />
            <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
                <TextInput label="Camera Name" value={camName} onChange={setCamName} placeholder="e.g. Welding Bay A" />
                <TextInput label="RTSP URL" value={camRtsp} onChange={setCamRtsp} placeholder="rtsp://192.168.1.x:554/stream" />
                <SelectInput label="Zone" value={camZone} onChange={setCamZone} options={[{ value: '', label: 'No zone' }, ...zones.map(z => ({ value: z.id, label: z.name }))]} />
                <SelectInput label="Inference FPS" value={camFps} onChange={setCamFps} options={[1,2,3,4,5].map(n => ({ value: String(n), label: `${n} FPS` }))} />
                <TextInput
                  label="Confidence Threshold (0.05-1.0)"
                  value={camThreshold}
                  onChange={setCamThreshold}
                  placeholder={`leave empty to use global ${globalConfidence.toFixed(2)}`}
                />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn variant="primary" onClick={saveCam}>{editingCamId ? 'Update Camera' : 'Add Camera'}</Btn>
                {editingCamId && <Btn onClick={beginCreateCam}>Cancel</Btn>}
              </div>
            </div>
          </Card>
          <Card style={{ overflow: 'hidden' }}>
            <CardHeader title="Cameras" subtitle={`${cameras.filter(c => c.status === 'active').length}/${cameras.length} active`} />
            {cameras.length === 0
              ? <EmptyState icon="📷" title="No cameras registered" sub="Add your first camera above" />
              : (
                <div className="data-table-wrap">
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr>
                        {['Name', 'Zone', 'RTSP', 'FPS', 'Threshold', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {cameras.map((c, i) => (
                        <tr key={c.id} style={{ borderBottom: i < cameras.length - 1 ? '0.5px solid var(--border)' : 'none' }}
                          onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                          onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                          <td style={{ padding: '11px 18px', fontWeight: 600, fontSize: 13 }}>{c.name}</td>
                          <td style={{ padding: '11px 18px' }}><Tag>{c.zone_name ?? 'No zone'}</Tag></td>
                          <td style={{ padding: '11px 18px', fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-3)', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.rtsp_url ?? '—'}</td>
                          <td style={{ padding: '11px 18px', fontFamily: 'var(--font-mono)', fontSize: 12 }}>{c.inference_fps} fps</td>
                          <td style={{ padding: '11px 18px', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                            {c.detection_confidence != null
                              ? c.detection_confidence.toFixed(2)
                              : `global (${globalConfidence.toFixed(2)})`}
                          </td>
                          <td style={{ padding: '11px 18px' }}>
                            <Badge color={c.status === 'active' ? 'var(--green)' : c.status === 'error' ? 'var(--red)' : 'var(--text-3)'} dimColor={c.status === 'active' ? 'var(--green-dim)' : c.status === 'error' ? 'var(--red-dim)' : 'var(--bg-input)'} size="sm">{c.status}</Badge>
                          </td>
                          <td style={{ padding: '11px 18px' }}>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <Btn size="sm" onClick={() => beginEditCam(c)}>Edit</Btn>
                              <Btn size="sm" variant="danger" onClick={() => deleteCam(c.id)}>Remove</Btn>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Card>
        </div>
      )}

      {/* ── Users ───────────────────────────────────────────── */}
      {activeTab === 'users' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card>
            <CardHeader title="Invite User" subtitle="Create supervisor or admin accounts" />
            <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr 1fr', gap: 12 }}>
                <TextInput label="Full Name" value={inviteName} onChange={setInviteName} placeholder="e.g. John Smith" />
                <TextInput label="Email" type="email" value={inviteEmail} onChange={setInviteEmail} placeholder="user@company.com" />
                <SelectInput label="Role" value={inviteRole} onChange={v => setInviteRole(v as 'supervisor' | 'admin')} options={[{ value: 'supervisor', label: 'Supervisor' }, { value: 'admin', label: 'Admin' }]} />
              </div>
              <Btn variant="primary" onClick={inviteUser} disabled={loadingInvite}>{loadingInvite ? 'Inviting…' : 'Send Invite'}</Btn>
            </div>
          </Card>
          <Card style={{ overflow: 'hidden' }}>
            <CardHeader title="All Users" subtitle={`${users.length} accounts`} />
            <div className="data-table-wrap">
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    {['Name', 'Email', 'Role', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {users.map((u, i) => (
                    <tr key={u.id} style={{ borderBottom: i < users.length - 1 ? '0.5px solid var(--border)' : 'none' }}
                      onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                      onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                      <td style={{ padding: '11px 22px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{ width: 30, height: 30, borderRadius: '50%', background: 'var(--blue-dim)', border: '1px solid rgba(59,130,246,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, color: 'var(--blue)', flexShrink: 0 }}>
                            {u.full_name.split(' ').map((n: string) => n[0]).join('').slice(0,2).toUpperCase()}
                          </div>
                          <div>
                            <div style={{ fontSize: 13, fontWeight: 600 }}>{u.full_name}</div>
                            {u.force_password_change && <div style={{ fontSize: 10, color: 'var(--amber)' }}>⚠ Must change password</div>}
                          </div>
                        </div>
                      </td>
                      <td style={{ padding: '11px 22px', fontSize: 12, color: 'var(--text-2)', fontFamily: 'var(--font-mono)' }}>{u.email}</td>
                      <td style={{ padding: '11px 22px' }}>
                        <Badge color={u.role === 'admin' ? 'var(--purple)' : 'var(--blue)'} dimColor={u.role === 'admin' ? 'var(--purple-dim)' : 'var(--blue-dim)'} size="sm">{u.role}</Badge>
                      </td>
                      <td style={{ padding: '11px 22px' }}>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          <Badge color={u.is_active ? 'var(--green)' : 'var(--text-3)'} dimColor={u.is_active ? 'var(--green-dim)' : 'var(--bg-input)'} size="sm">{u.is_active ? 'Active' : 'Inactive'}</Badge>
                          {u.erased_at && <Badge color="var(--text-3)" dimColor="var(--bg-input)" size="sm">Erased</Badge>}
                          {!u.erased_at && u.email_verified === false && <Badge color="var(--amber)" dimColor="var(--amber-dim)" size="sm">Invite pending</Badge>}
                          {u.locked_until && new Date(u.locked_until) > new Date() && <Badge color="var(--red)" dimColor="var(--red-dim)" size="sm">Locked</Badge>}
                        </div>
                      </td>
                      <td style={{ padding: '11px 22px' }}>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {u.id !== user?.id && (
                            <Btn size="sm" variant={u.is_active ? 'danger' : 'success'} onClick={() => toggleUserActive(u)}>
                              {u.is_active ? 'Deactivate' : 'Activate'}
                            </Btn>
                          )}
                          {hasApiUrl() && !u.erased_at && (
                            <>
                              {u.email_verified === false && u.is_active && (
                                <Btn size="sm" onClick={() => resendUserInvite(u)} disabled={busyUserId === u.id}>Resend invite</Btn>
                              )}
                              {u.id !== user?.id && u.email_verified !== false && (
                                <Btn size="sm" onClick={() => setUserAction({ kind: 'reset', user: u })}>Reset password</Btn>
                              )}
                              <Btn size="sm" onClick={() => exportUserData(u)} disabled={busyUserId === u.id}>Export data</Btn>
                              {u.id !== user?.id && (
                                <Btn size="sm" variant="danger" onClick={() => setUserAction({ kind: 'erase', user: u })}>Erase personal data</Btn>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      <ConfirmModal
        open={userAction !== null}
        title={userAction?.kind === 'erase' ? 'Erase personal data' : 'Reset password'}
        confirmLabel={userAction?.kind === 'erase' ? 'Erase permanently' : 'Email temporary password'}
        variant={userAction?.kind === 'erase' ? 'danger' : 'primary'}
        requireText={userAction?.kind === 'erase' ? userAction.user.email : undefined}
        busy={userActionBusy}
        onConfirm={() => void confirmUserAction()}
        onClose={() => setUserAction(null)}
      >
        {userAction?.kind === 'erase' ? (
          <>
            This anonymizes <strong>{userAction.user.full_name}</strong>'s name and email and removes their password, so the account can no longer sign in.
            Audit records and resolved violations keep a reference to the anonymized user. <strong>This cannot be undone.</strong>
            {' '}Consider exporting their data first.
          </>
        ) : userAction ? (
          <>
            Generate a new temporary password for <strong>{userAction.user.full_name}</strong> and email it to{' '}
            <span style={{ fontFamily: 'var(--font-mono)' }}>{userAction.user.email}</span>. They must change it at next sign-in.
          </>
        ) : null}
      </ConfirmModal>

      {/* ── Model ───────────────────────────────────────────── */}
      {activeTab === 'model' && <ModelTab token={token} />}

      {/* ── Audit log ───────────────────────────────────────── */}
      {activeTab === 'audit' && <AuditLogTab token={token} />}

      {/* ── Zones ───────────────────────────────────────────── */}
      {activeTab === 'zones' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card>
            <CardHeader title={editingZoneId ? 'Edit Zone' : 'Create Zone'} subtitle="Configure zones and required PPE"
              right={editingZoneId ? <Btn size="sm" onClick={beginCreateZone}>+ New</Btn> : null} />
            <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
                <TextInput label="Zone Name" value={zoneName} onChange={setZoneName} placeholder="e.g. Welding Bay" />
                <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
                  <Checkbox checked={zoneActive} onChange={setZoneActive} label="Zone is active" />
                </div>
              </div>
              <Textarea label="Description" value={zoneDesc} onChange={setZoneDesc} placeholder="Optional" rows={2} />
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 10 }}>Required PPE</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {PPE_SLUGS.map(slug => {
                    const sel = zonePpe.includes(slug)
                    const c = ppeColor(slug)
                    return (
                      <button key={slug} onClick={() => setZonePpe(r => r.includes(slug) ? r.filter(x => x !== slug) : [...r, slug])}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 'var(--r-sm)', border: `1px solid ${sel ? c.color + '55' : 'var(--border)'}`, background: sel ? c.dim : 'transparent', color: sel ? c.color : 'var(--text-3)', fontSize: 12, cursor: 'pointer' }}>
                        {ppeIcon(slug)} {displayPpe(slug)}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn variant="primary" onClick={saveZone}>{editingZoneId ? 'Update' : 'Create Zone'}</Btn>
                {editingZoneId && <Btn onClick={beginCreateZone}>Cancel</Btn>}
              </div>
            </div>
          </Card>
          <Card style={{ overflow: 'hidden' }}>
            <CardHeader title="All Zones" subtitle={`${zones.length} zones`} />
            <div className="data-table-wrap">
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    {['Zone', 'Required PPE', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {zones.map((z, i) => (
                    <tr key={z.id} style={{ borderBottom: i < zones.length - 1 ? '0.5px solid var(--border)' : 'none' }}
                      onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                      onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                      <td style={{ padding: '11px 22px', fontWeight: 600 }}>{z.name}</td>
                      <td style={{ padding: '11px 22px' }}>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {(z.required_ppe ?? []).map(p => { const c = ppeColor(p); return <Badge key={p} color={c.color} dimColor={c.dim} size="sm">{ppeIcon(p)}</Badge> })}
                        </div>
                      </td>
                      <td style={{ padding: '11px 22px' }}>
                        <Badge color={z.is_active ? 'var(--green)' : 'var(--text-3)'} dimColor={z.is_active ? 'var(--green-dim)' : 'var(--bg-input)'} size="sm">{z.is_active ? 'Active' : 'Inactive'}</Badge>
                      </td>
                      <td style={{ padding: '11px 22px' }}>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <Btn size="sm" onClick={() => beginEditZone(z)}>Edit</Btn>
                          <Btn size="sm" variant="danger" onClick={() => deleteZone(z.id)}>Delete</Btn>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* ── Webhooks ─────────────────────────────────────────── */}
      {activeTab === 'notifications' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card>
            <CardHeader title={editingWhId ? 'Edit Webhook' : 'Add Webhook'} subtitle="Receive HMAC-signed alerts on new violations"
              right={editingWhId ? <Btn size="sm" onClick={beginCreateWh}>+ New</Btn> : null} />
            <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
                <TextInput label="Name" value={whName} onChange={setWhName} placeholder="e.g. Slack Alerts" />
                <TextInput label="URL" value={whUrl} onChange={setWhUrl} placeholder="https://hooks.slack.com/…" />
              </div>
              <TextInput label="Secret (HMAC signing, optional)" value={whSecret} onChange={setWhSecret} placeholder="Leave blank if no verification needed" />
              <div style={{ padding: '10px 12px', background: 'var(--bg-input)', borderRadius: 'var(--r-sm)', fontSize: 12, color: 'var(--text-3)', lineHeight: 1.6 }}>
                📬 Each violation fires a <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--blue)' }}>POST</code> to your URL with header <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-2)' }}>X-PPE-Signature</code>.
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn variant="primary" onClick={saveWh}>{editingWhId ? 'Update Webhook' : 'Add Webhook'}</Btn>
                {editingWhId && <Btn onClick={beginCreateWh}>Cancel</Btn>}
              </div>
            </div>
          </Card>
          <Card style={{ overflow: 'hidden' }}>
            <CardHeader title="Registered Webhooks" subtitle={`${webhooks.filter(w => w.is_active).length} active`} />
            {webhooks.length === 0
              ? <EmptyState icon="🔔" title="No webhooks" sub="Add your first webhook above" />
              : (
                <div className="data-table-wrap">
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr>
                        {['Name', 'URL', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {webhooks.map((w, i) => (
                        <tr key={w.id} style={{ borderBottom: i < webhooks.length - 1 ? '0.5px solid var(--border)' : 'none' }}
                          onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                          onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                          <td style={{ padding: '11px 22px', fontWeight: 600 }}>{w.name}</td>
                          <td style={{ padding: '11px 22px', fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--blue)', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{w.url}</td>
                          <td style={{ padding: '11px 22px' }}>
                            <Badge color={w.is_active ? 'var(--green)' : 'var(--text-3)'} dimColor={w.is_active ? 'var(--green-dim)' : 'var(--bg-input)'} size="sm">{w.is_active ? 'Active' : 'Inactive'}</Badge>
                          </td>
                          <td style={{ padding: '11px 22px' }}>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <Btn size="sm" onClick={() => beginEditWh(w)}>Edit</Btn>
                              <Btn size="sm" variant={w.is_active ? 'danger' : 'success'} onClick={() => toggleWh(w)}>{w.is_active ? 'Disable' : 'Enable'}</Btn>
                              <Btn size="sm" variant="danger" onClick={() => deleteWh(w.id)}>Remove</Btn>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Card>
        </div>
      )}

    </div>
  )
}
