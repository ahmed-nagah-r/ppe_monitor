import React, { useEffect, useRef, createContext, useContext, useState, useCallback, useMemo } from 'react'
import { createPortal } from 'react-dom'

/* ── Badge ─────────────────────────────────────────────────── */
interface BadgeProps { color: string; dimColor: string; children: React.ReactNode; size?: 'sm' | 'md' }
export function Badge({ color, dimColor, children, size = 'md' }: BadgeProps) {
  return (
    <span style={{
      background: dimColor, color, border: `0.5px solid ${color}44`,
      borderRadius: 99, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4,
      padding: size === 'sm' ? '2px 8px' : '3px 10px',
      fontSize: size === 'sm' ? 10 : 11, whiteSpace: 'nowrap',
    }}>{children}</span>
  )
}

/* ── StatusDot ─────────────────────────────────────────────── */
export function StatusDot({ color, pulse }: { color: string; pulse?: boolean }) {
  return (
    <span style={{
      width: 7, height: 7, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0,
      boxShadow: `0 0 5px ${color}88`,
      animation: pulse ? 'pulse-dot 2s ease-in-out infinite' : 'none',
    }}/>
  )
}

/* ── Card ──────────────────────────────────────────────────── */
interface CardProps { children: React.ReactNode; style?: React.CSSProperties; className?: string }
export function Card({ children, style, className }: CardProps) {
  return (
    <div className={className} style={{
      background: 'var(--bg-card)', border: '0.5px solid var(--border)',
      borderRadius: 'var(--r-lg)', ...style
    }}>{children}</div>
  )
}

/* ── CardHeader ────────────────────────────────────────────── */
export function CardHeader({ title, subtitle, right }: { title: string; subtitle?: string; right?: React.ReactNode }) {
  return (
    <div style={{ padding: '18px 22px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '0.5px solid var(--border)' }}>
      <div>
        <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-1)' }}>{title}</div>
        {subtitle && <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 2 }}>{subtitle}</div>}
      </div>
      {right && <div>{right}</div>}
    </div>
  )
}

/* ── Button ────────────────────────────────────────────────── */
interface BtnProps {
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  children: React.ReactNode
  variant?: 'ghost' | 'primary' | 'danger' | 'success'
  size?: 'sm' | 'md'
  style?: React.CSSProperties
  disabled?: boolean
  type?: 'button' | 'submit' | 'reset'
}
export function Btn({ onClick, children, variant = 'ghost', size = 'md', style, disabled, type = 'button' }: BtnProps) {
  const base: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 6,
    border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)',
    fontSize: size === 'sm' ? 11 : 13, fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer',
    padding: size === 'sm' ? '4px 10px' : '7px 14px',
    transition: 'all 0.15s', opacity: disabled ? 0.5 : 1,
  }
  const variants: Record<string, React.CSSProperties> = {
    ghost:   { background: 'var(--bg-surface)', color: 'var(--text-2)' },
    primary: { background: 'var(--blue)', color: '#fff', border: 'none' },
    danger:  { background: 'var(--red-dim)', color: 'var(--red)', borderColor: 'var(--red)44' },
    success: { background: 'var(--green-dim)', color: 'var(--green)', borderColor: 'var(--green)44' },
  }
  return <button type={type} onClick={onClick} disabled={disabled} style={{ ...base, ...variants[variant], ...style }}>{children}</button>
}

/* ── ProgressBar ───────────────────────────────────────────── */
export function ProgressBar({ pct, color }: { pct: number; color: string }) {
  return (
    <div style={{ height: 5, background: 'var(--bg-input)', borderRadius: 3, overflow: 'hidden', flex: 1 }}>
      <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 3, transition: 'width 0.6s ease' }}/>
    </div>
  )
}

/* ── MetricCard ────────────────────────────────────────────── */
interface MetricProps { label: string; value: string; delta?: string; deltaDir?: 'up' | 'down' | 'neutral'; accent?: string; icon?: React.ReactNode }
export function MetricCard({ label, value, delta, deltaDir = 'neutral', accent, icon }: MetricProps) {
  const dc = deltaDir === 'up' ? 'var(--green)' : deltaDir === 'down' ? 'var(--red)' : 'var(--text-3)'
  return (
    <Card style={{ padding: '18px 20px' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{label}</div>
        {icon && <div style={{ color: 'var(--text-3)', opacity: 0.6 }}>{icon}</div>}
      </div>
      <div style={{ fontSize: 30, fontWeight: 700, letterSpacing: '-0.03em', color: accent ?? 'var(--text-1)', lineHeight: 1, marginBottom: 8, fontFamily: 'var(--font-mono)' }}>{value}</div>
      {delta && (
        <div style={{ fontSize: 12, color: dc, display: 'flex', alignItems: 'center', gap: 4 }}>
          {deltaDir === 'up' && '↑'}{deltaDir === 'down' && '↓'} {delta}
        </div>
      )}
    </Card>
  )
}

/* ── EmptyState ────────────────────────────────────────────── */
export function EmptyState({ icon, title, sub }: { icon: string; title: string; sub?: string }) {
  return (
    <div style={{ textAlign: 'center', padding: '40px 20px', color: 'var(--text-3)' }}>
      <div style={{ fontSize: 36, marginBottom: 12 }}>{icon}</div>
      <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text-2)', marginBottom: 6 }}>{title}</div>
      {sub && <div style={{ fontSize: 12 }}>{sub}</div>}
    </div>
  )
}

/* ── Tag ───────────────────────────────────────────────────── */
export function Tag({ children, color }: { children: React.ReactNode; color?: string }) {
  return (
    <span style={{
      fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 500,
      color: color ?? 'var(--text-3)', background: 'var(--bg-input)',
      border: '0.5px solid var(--border)', borderRadius: 4, padding: '2px 7px'
    }}>{children}</span>
  )
}

/* ── TextInput ─────────────────────────────────────────────── */
interface TextInputProps {
  value: string; onChange: (v: string) => void; placeholder?: string
  type?: string; label?: string; disabled?: boolean; style?: React.CSSProperties
}
export function TextInput({ value, onChange, placeholder, type = 'text', label, disabled, style }: TextInputProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, ...style }}>
      {label && <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{label}</label>}
      <input
        type={type} value={value} placeholder={placeholder} disabled={disabled}
        onChange={e => onChange(e.target.value)}
        style={{
          background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)',
          padding: '8px 12px', color: 'var(--text-1)', fontSize: 13, fontFamily: 'var(--font-ui)',
          outline: 'none', width: '100%', opacity: disabled ? 0.5 : 1,
        }}
      />
    </div>
  )
}

/* ── Textarea ──────────────────────────────────────────────── */
interface TextareaProps { value: string; onChange: (v: string) => void; placeholder?: string; label?: string; rows?: number }
export function Textarea({ value, onChange, placeholder, label, rows = 3 }: TextareaProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      {label && <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{label}</label>}
      <textarea
        value={value} placeholder={placeholder} rows={rows}
        onChange={e => onChange(e.target.value)}
        style={{
          background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)',
          padding: '8px 12px', color: 'var(--text-1)', fontSize: 13, fontFamily: 'var(--font-ui)',
          outline: 'none', resize: 'vertical', width: '100%',
        }}
      />
    </div>
  )
}

/* ── SelectInput ───────────────────────────────────────────── */
interface SelectInputProps { value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; label?: string; style?: React.CSSProperties }
export function SelectInput({ value, onChange, options, label, style }: SelectInputProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, ...style }}>
      {label && <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{label}</label>}
      <select
        value={value} onChange={e => onChange(e.target.value)}
        style={{
          background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 'var(--r-sm)',
          padding: '8px 12px', color: 'var(--text-1)', fontSize: 13, fontFamily: 'var(--font-ui)',
          outline: 'none', cursor: 'pointer', width: '100%',
        }}
      >
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )
}

/* ── Checkbox ──────────────────────────────────────────────── */
interface CheckboxProps { checked: boolean; onChange: (v: boolean) => void; label?: string }
export function Checkbox({ checked, onChange, label }: CheckboxProps) {
  return (
    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13, color: 'var(--text-2)' }}>
      <input
        type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)}
        style={{ width: 15, height: 15, accentColor: 'var(--blue)', cursor: 'pointer' }}
      />
      {label}
    </label>
  )
}

/* ── Tabs ──────────────────────────────────────────────────── */
interface TabsProps { tabs: { key: string; label: string; icon?: React.ReactNode }[]; active: string; onChange: (key: string) => void }
export function Tabs({ tabs, active, onChange }: TabsProps) {
  return (
    <div style={{ display: 'flex', gap: 2, background: 'var(--bg-input)', borderRadius: 10, padding: 4, flexWrap: 'wrap' }}>
      {tabs.map(t => (
        <button key={t.key} onClick={() => onChange(t.key)} style={{
          padding: '7px 14px', borderRadius: 8, border: 'none', fontSize: 12, fontWeight: 500, cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 6, transition: 'all 0.15s',
          background: active === t.key ? 'var(--bg-card)' : 'transparent',
          color: active === t.key ? 'var(--text-1)' : 'var(--text-3)',
          boxShadow: active === t.key ? '0 1px 4px rgba(0,0,0,0.15)' : 'none',
        }}>
          {t.icon}{t.label}
        </button>
      ))}
    </div>
  )
}

/* ── Modal ─────────────────────────────────────────────────── */
interface ModalProps { open: boolean; onClose: () => void; title: string; children: React.ReactNode; width?: number }
export function Modal({ open, onClose, title, children, width = 560 }: ModalProps) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    if (open) window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [open, onClose])

  if (!open) return null
  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
        backdropFilter: 'blur(4px)',
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: 'var(--bg-card)', border: '0.5px solid var(--border-lg)',
          borderRadius: 'var(--r-xl)', width: '100%', maxWidth: width,
          maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 24px 64px rgba(0,0,0,0.4)',
          animation: 'modal-in 0.2s cubic-bezier(0.34,1.56,0.64,1) both',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '0.5px solid var(--border)' }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{title}</div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-3)', fontSize: 18, lineHeight: 1 }}>✕</button>
        </div>
        <div style={{ padding: 22 }}>{children}</div>
      </div>
    </div>,
    document.body
  )
}

/* ── Toast System ──────────────────────────────────────────── */
interface ToastItem { id: string; message: string; description?: string; type: 'success' | 'error' | 'info' | 'warning' }
interface ToastContextValue { toast: { success: (m: string, d?: string) => void; error: (m: string, d?: string) => void; info: (m: string, d?: string) => void; warning: (m: string, d?: string) => void } }
const ToastContext = createContext<ToastContextValue>({ toast: { success: () => {}, error: () => {}, info: () => {}, warning: () => {} } })

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const add = useCallback((type: ToastItem['type'], message: string, description?: string) => {
    const id = Math.random().toString(36).slice(2)
    setToasts(t => [...t, { id, message, description, type }])
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 5000)
  }, [])
  const value = useMemo<ToastContextValue>(() => ({
    toast: { success: (m, d) => add('success', m, d), error: (m, d) => add('error', m, d), info: (m, d) => add('info', m, d), warning: (m, d) => add('warning', m, d) },
  }), [add])
  const colors: Record<string, string> = { success: 'var(--green)', error: 'var(--red)', info: 'var(--blue)', warning: 'var(--amber)' }
  const icons: Record<string, string> = { success: '✓', error: '✕', info: 'ℹ', warning: '⚠' }
  return (
    <ToastContext.Provider value={value}>
      {children}
      {createPortal(
        <div style={{ position: 'fixed', top: 20, right: 20, zIndex: 9999, display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 360 }}>
          {toasts.map(t => (
            <div key={t.id} style={{
              background: 'var(--bg-card)', border: `0.5px solid ${colors[t.type]}44`,
              borderRadius: 'var(--r)', padding: '12px 14px', display: 'flex', gap: 10,
              boxShadow: `0 4px 20px rgba(0,0,0,0.3), 0 0 0 1px ${colors[t.type]}22`,
              animation: 'modal-in 0.2s cubic-bezier(0.34,1.56,0.64,1) both',
            }}>
              <span style={{ color: colors[t.type], fontSize: 14, fontWeight: 700, flexShrink: 0 }}>{icons[t.type]}</span>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-1)' }}>{t.message}</div>
                {t.description && <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 2 }}>{t.description}</div>}
              </div>
              <button onClick={() => setToasts(ts => ts.filter(x => x.id !== t.id))} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-3)', fontSize: 12, alignSelf: 'flex-start', flexShrink: 0 }}>✕</button>
            </div>
          ))}
        </div>,
        document.body
      )}
    </ToastContext.Provider>
  )
}

export const useToast = () => useContext(ToastContext)
