import React from 'react'
import { Card, CardHeader, Tag } from '../ui'
import { AuthedMediaLink } from '../ui/AuthedMedia'
import { displayPpe } from '../../lib/ppeLabels'
import type { OfflineVideoAnalysisResultDto } from '../../lib/inference/types'

export function InferenceResultsView({ result }: { result: OfflineVideoAnalysisResultDto }) {
  const violationFrames = result.detections.filter((d) => d.violation).length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card>
        <CardHeader
          title="Analysis summary"
          subtitle={`${result.frames_analyzed} frames · model ${result.model_version ?? '—'}`}
        />
        <div
          style={{
            padding: '14px 20px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
            gap: 12,
            fontSize: 13,
          }}
        >
          <div>
            <div style={{ color: 'var(--text-3)', fontSize: 11 }}>Camera ID</div>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, wordBreak: 'break-all' }}>
              {result.camera_id}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-3)', fontSize: 11 }}>Required PPE</div>
            <div>{result.required_ppe.map(displayPpe).join(', ')}</div>
          </div>
          <div>
            <div style={{ color: 'var(--text-3)', fontSize: 11 }}>Violation detections</div>
            <div style={{ fontWeight: 700, color: violationFrames > 0 ? 'var(--red)' : 'var(--green)' }}>
              {violationFrames}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-3)', fontSize: 11 }}>Events</div>
            <div>
              {result.started_events.length} started · {result.finalized_events.length} finalized
            </div>
          </div>
        </div>
      </Card>

      {result.started_events.length > 0 && (
        <Card>
          <CardHeader title="Started events" subtitle="POST /detect started_events" />
          <div className="data-table-wrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  {['Event', 'Track', 'Missing PPE', 'Confidence', 'Snapshot'].map((h) => (
                    <th
                      key={h}
                      style={{
                        textAlign: 'left',
                        padding: '8px 16px',
                        color: 'var(--text-3)',
                        borderBottom: '0.5px solid var(--border)',
                      }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.started_events.map((e) => (
                  <tr key={e.id} style={{ borderBottom: '0.5px solid var(--border)' }}>
                    <td style={{ padding: '8px 16px', fontFamily: 'var(--font-mono)' }}>
                      {e.id.slice(0, 8)}…
                    </td>
                    <td style={{ padding: '8px 16px' }}>{e.track_id}</td>
                    <td style={{ padding: '8px 16px' }}>
                      {e.delta_missing_ppe.map((p) => (
                        <Tag key={p} color="var(--red)">
                          {displayPpe(p)}
                        </Tag>
                      ))}
                    </td>
                    <td style={{ padding: '8px 16px' }}>{e.confidence}</td>
                    <td style={{ padding: '8px 16px' }}>
                      {e.snapshot_url ? (
                        <AuthedMediaLink href={e.snapshot_url} style={{ color: 'var(--blue)' }}>
                          View
                        </AuthedMediaLink>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {result.finalized_events.length > 0 && (
        <Card>
          <CardHeader title="Finalized events" subtitle="POST /detect finalized_events" />
          <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
            {result.finalized_events.map((e) => (
              <div
                key={e.id}
                style={{
                  padding: 12,
                  borderRadius: 'var(--r-sm)',
                  border: '0.5px solid var(--border)',
                  background: 'var(--bg-input)',
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13 }}>
                  Event {e.id.slice(0, 8)}… · track {e.track_id}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 4 }}>
                  Missing: {e.missing_ppe.map(displayPpe).join(', ') || '—'}
                </div>
                <div style={{ display: 'flex', gap: 12, marginTop: 8, fontSize: 12 }}>
                  {e.video_url && (
                    <AuthedMediaLink href={e.video_url} style={{ color: 'var(--blue)' }}>
                      Video clip
                    </AuthedMediaLink>
                  )}
                  {e.thumbnail_url && (
                    <AuthedMediaLink href={e.thumbnail_url} style={{ color: 'var(--blue)' }}>
                      Thumbnail
                    </AuthedMediaLink>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <CardHeader title="Per-frame detections" subtitle="Latest frame-level boxes" />
        <div className="data-table-wrap">
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                {['Person', 'Violation', 'Missing', 'Confidence'].map((h) => (
                  <th
                    key={h}
                    style={{
                      textAlign: 'left',
                      padding: '8px 16px',
                      color: 'var(--text-3)',
                      borderBottom: '0.5px solid var(--border)',
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.detections.slice(0, 50).map((d, i) => (
                <tr key={`${d.person_id}-${i}`} style={{ borderBottom: '0.5px solid var(--border)' }}>
                  <td style={{ padding: '8px 16px' }}>{d.person_id}</td>
                  <td style={{ padding: '8px 16px', color: d.violation ? 'var(--red)' : 'var(--green)' }}>
                    {d.violation ? 'Yes' : 'No'}
                  </td>
                  <td style={{ padding: '8px 16px' }}>
                    {d.missing_ppe.map(displayPpe).join(', ') || '—'}
                  </td>
                  <td style={{ padding: '8px 16px' }}>{d.confidence.toFixed(3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {result.detections.length > 50 && (
            <div style={{ padding: 12, fontSize: 12, color: 'var(--text-3)' }}>
              Showing first 50 of {result.detections.length} detection rows.
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}
