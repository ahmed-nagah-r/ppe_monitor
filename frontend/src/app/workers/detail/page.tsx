import React from 'react'
import { useParams, Link } from 'react-router'
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { Card, CardHeader, Badge, Btn, ProgressBar, Tag } from '../../../components/ui'
import { workers } from '../../../lib/data'
import { statusColor } from '../../../lib/utils'
import { PPE_SLUGS, displayPpe, ppeColor, ppeIcon } from '../../../lib/ppeLabels'
import { useBreakpoint } from '../../../lib/useBreakpoint'

const complianceTrend = [
  { day: 'Mon', rate: 95 }, { day: 'Tue', rate: 88 }, { day: 'Wed', rate: 92 },
  { day: 'Thu', rate: 85 }, { day: 'Fri', rate: 94 }, { day: 'Sat', rate: 90 }, { day: 'Today', rate: 87 },
]

const ppeMockStats: Record<string, number> = { helmet: 94, vest: 88, gloves: 91, goggles: 96, boots: 99 }

export default function WorkerDetailPage() {
  const { id } = useParams<{ id: string }>()
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const worker = workers.find(w => w.id === id) ?? workers[0]

  const color = worker.complianceScore >= 90 ? 'var(--green)' : worker.complianceScore >= 80 ? 'var(--amber)' : 'var(--red)'

  return (
    <div style={{ padding: isMobile ? '16px' : '24px 28px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div role="note" style={{ padding: '10px 14px', background: 'var(--amber-dim)', border: '0.5px solid rgba(245,158,11,0.35)', borderRadius: 8, fontSize: 13, color: 'var(--amber)', fontWeight: 600 }}>
        Demo data — this profile is generated mock content, not a real worker record.
      </div>

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Link to="/analytics">
          <Btn size="sm">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="15 18 9 12 15 6"/></svg>
            Back
          </Btn>
        </Link>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>Worker Profile</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)' }}>Compliance history and statistics</div>
        </div>
      </div>

      {/* Worker info card */}
      <Card>
        <div style={{ padding: isMobile ? '16px' : '24px 28px', display: 'flex', flexDirection: isMobile ? 'column' : 'row', alignItems: isMobile ? 'flex-start' : 'flex-start', gap: isMobile ? 16 : 24 }}>
          {/* Avatar */}
          <div style={{
            width: 72, height: 72, borderRadius: '50%', flexShrink: 0,
            background: 'var(--blue-dim)', border: `3px solid ${color}`,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 22, fontWeight: 800, color: 'var(--blue)',
          }}>{worker.avatar}</div>

          <div style={{ flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 12 }}>
              <div>
                <div style={{ fontSize: 20, fontWeight: 700 }}>{worker.name}</div>
                <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 2 }}>ID: {worker.id}</div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <Badge color="var(--blue)" dimColor="var(--blue-dim)">{worker.role}</Badge>
                  <Badge color="var(--text-2)" dimColor="var(--bg-input)">{worker.department}</Badge>
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 32, fontWeight: 800, fontFamily: 'var(--font-mono)', color }}>{worker.complianceScore}%</div>
                <div style={{ fontSize: 11, color: 'var(--text-3)' }}>Overall Compliance</div>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr 1fr' : 'repeat(3, 1fr)', gap: 12, paddingTop: 16, borderTop: '0.5px solid var(--border)' }}>
              {[
                { label: 'Department', value: worker.department },
                { label: 'Total Violations', value: String(worker.violations) },
                { label: 'Shift', value: 'Day (7AM – 3PM)' },
              ].map(item => (
                <div key={item.label}>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 4 }}>{item.label}</div>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>{item.value}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Card>

      {/* Stats grid */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2,1fr)' : 'repeat(4, 1fr)', gap: isMobile ? 10 : 14 }}>
        {[
          { label: 'Compliance Score', value: `${worker.complianceScore}%`, accent: color, delta: '+2.3% this week' },
          { label: 'Total Violations', value: String(worker.violations), accent: 'var(--red)', delta: 'Last 30 days' },
          { label: 'Days Active', value: '156', accent: 'var(--text-1)', delta: 'Since Jan 2024' },
          { label: 'Most Common', value: 'Helmet', accent: 'var(--amber)', delta: `${Math.max(1, Math.floor(worker.violations * 0.4))} violations` },
        ].map(s => (
          <Card key={s.label} style={{ padding: '18px 20px' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 8 }}>{s.label}</div>
            <div style={{ fontSize: 28, fontWeight: 800, fontFamily: 'var(--font-mono)', color: s.accent, marginBottom: 6 }}>{s.value}</div>
            <div style={{ fontSize: 11, color: 'var(--text-3)' }}>{s.delta}</div>
          </Card>
        ))}
      </div>

      {/* Charts row */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 14 }}>
        {/* Compliance trend chart */}
        <Card>
          <CardHeader title="Compliance Trend" subtitle="Daily rate over the last 7 days" />
          <div style={{ padding: '16px 12px 12px' }}>
            <ResponsiveContainer width="100%" height={200}>
              <AreaChart data={complianceTrend} margin={{ top: 5, right: 5, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="workerGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={color} stopOpacity={0.2}/>
                    <stop offset="95%" stopColor={color} stopOpacity={0}/>
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)" vertical={false}/>
                <XAxis dataKey="day" tick={{ fill: 'var(--text-3)', fontSize: 11 }} axisLine={false} tickLine={false}/>
                <YAxis domain={[70, 100]} tick={{ fill: 'var(--text-3)', fontSize: 11, fontFamily: 'var(--font-mono)' }} axisLine={false} tickLine={false} tickFormatter={v => `${v}%`}/>
                <Tooltip contentStyle={{ background: 'var(--bg-card)', border: '0.5px solid var(--border-md)', borderRadius: 8, fontSize: 12 }} formatter={(v) => [`${v}%`, 'Compliance']}/>
                <Area type="monotone" dataKey="rate" stroke={color} strokeWidth={2.5} fill="url(#workerGrad)" dot={{ r: 4, fill: color }} activeDot={{ r: 6 }}/>
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>

        {/* PPE breakdown */}
        <Card>
          <CardHeader title="PPE Compliance Breakdown" subtitle="Rate by equipment type" />
          <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {PPE_SLUGS.map(slug => {
              const rate = ppeMockStats[slug] ?? 90
              const c = ppeColor(slug)
              const barColor = rate >= 90 ? 'var(--green)' : rate >= 80 ? 'var(--amber)' : 'var(--red)'
              return (
                <div key={slug}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12 }}>
                    <span style={{ color: 'var(--text-2)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span>{ppeIcon(slug)}</span>{displayPpe(slug)}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: barColor }}>{rate}%</span>
                  </div>
                  <ProgressBar pct={rate} color={barColor} />
                </div>
              )
            })}
          </div>
        </Card>
      </div>

      {/* Recent violations */}
      <Card>
        <CardHeader title="Recent Violations" subtitle="Latest compliance issues for this worker" />
        <div style={{ padding: '14px 22px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {worker.violations === 0 ? (
            <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--green)', fontSize: 14, fontWeight: 600 }}>✓ No violations recorded</div>
          ) : (
            Array.from({ length: Math.min(worker.violations, 4) }, (_, i) => {
              const slugs = PPE_SLUGS
              const slug = slugs[i % slugs.length]
              const c = ppeColor(slug)
              return (
                <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', background: 'var(--bg-input)', borderRadius: 'var(--r)', border: '0.5px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ width: 36, height: 36, borderRadius: 8, background: c.dim, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18 }}>{ppeIcon(slug)}</div>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Missing {displayPpe(slug)}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                        {new Date(Date.now() - (i + 1) * 3 * 24 * 60 * 60 * 1000).toLocaleDateString()} · Camera {i + 1}
                      </div>
                    </div>
                  </div>
                  <Badge color={c.color} dimColor={c.dim} size="sm">{displayPpe(slug)} Missing</Badge>
                </div>
              )
            })
          )}
        </div>
      </Card>
    </div>
  )
}
