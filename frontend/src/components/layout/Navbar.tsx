import React, { useState, useEffect, useRef, memo } from 'react'
import { useLocation, Link } from 'react-router'
import { StatusDot } from '../ui'
import { useAuth } from '../../lib/auth'
import { useTheme } from '../../lib/theme'
import { useBreakpoint } from '../../lib/useBreakpoint'
import { useRealtimeStatus, type RealtimeStatus } from '../../lib/realtime'
import type { DatabaseStatus } from '../../lib/systemStatus'

const nav = [
  { path: '/dashboard',  label: 'Dashboard',  icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg> },
  { path: '/violations', label: 'Violations', badge: true, icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> },
  { path: '/cameras',    label: 'Cameras',    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg> },
  { path: '/video-analysis', label: 'Video scan', icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg> },
  { path: '/zones',      label: 'Zones',      icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg> },
  { path: '/analytics',  label: 'Analytics',  icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg> },
]
const adminNav = [
  { path: '/settings', label: 'Settings', icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg> },
]

type StatusEntry = { label: string; sub: string; color: string }

function databaseStatusEntry(database: DatabaseStatus | null): StatusEntry {
  const label = 'PostgreSQL'
  if (!database) return { label, sub: 'Status unknown', color: 'var(--text-3)' }
  if (!database.ok) return { label, sub: 'Unreachable', color: 'var(--red)' }
  const latency = typeof database.latency_ms === 'number' ? ` · ${Math.round(database.latency_ms)} ms` : ''
  return { label, sub: `OK${latency}`, color: 'var(--green)' }
}

const WS_STATUS_STYLE: Record<RealtimeStatus, { color: string; title: string; pulse: boolean }> = {
  connected:    { color: 'var(--green)', title: 'Realtime connected',    pulse: true },
  connecting:   { color: 'var(--amber)', title: 'Realtime connecting…',  pulse: true },
  disconnected: { color: 'var(--red)',   title: 'Realtime disconnected', pulse: false },
}

const LiveClock = memo(function LiveClock() {
  const [time, setTime] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setTime(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  const timeStr = time.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  return <span style={{ fontSize: 11, color: 'var(--text-1)', fontFamily: 'var(--font-mono)', fontWeight: 600, letterSpacing: '0.04em' }}>{timeStr}</span>
})

export default function Navbar({ livePipelineReady = null, database = null }: {
  livePipelineReady?: boolean | null
  database?: DatabaseStatus | null
}) {
  const { pathname } = useLocation()
  const { user, token, clearAuth } = useAuth()
  const { theme, toggle } = useTheme()
  const bp = useBreakpoint()
  const wsStatus = WS_STATUS_STYLE[useRealtimeStatus(token)]
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const isAdmin = user?.role === 'admin'
  const isDark = theme === 'dark'
  const allNav = [...nav, ...(isAdmin ? adminNav : [])]
  const isMobile = bp === 'mobile'
  const isTablet = bp === 'tablet'
  const systemEntries: StatusEntry[] = [
    { label: 'Live Pipeline', sub: livePipelineReady === false ? 'Degraded' : 'Operational', color: livePipelineReady === false ? 'var(--amber)' : 'var(--green)' },
    databaseStatusEntry(database),
  ]
  const initials = user ? user.full_name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase() : 'SA'

  // Close drawer on route change
  useEffect(() => { setDrawerOpen(false) }, [pathname])

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setUserMenuOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // ── Shared nav link renderer ─────────────────────────────
  function NavLink({ item, inDrawer = false }: { item: typeof nav[0]; inDrawer?: boolean }) {
    const active = pathname === item.path || (item.path !== '/' && pathname.startsWith(item.path))
    if (inDrawer) {
      return (
        <Link to={item.path} style={{
          display: 'flex', alignItems: 'center', gap: 12,
          padding: '11px 20px', borderRadius: 10, margin: '2px 8px',
          color: active ? 'var(--blue)' : 'var(--text-2)',
          background: active ? 'var(--blue-dim)' : 'transparent',
          fontSize: 14, fontWeight: active ? 600 : 400,
          borderLeft: `2px solid ${active ? 'var(--blue)' : 'transparent'}`,
          textDecoration: 'none',
        }}>
          <span style={{ opacity: active ? 1 : 0.7 }}>{item.icon}</span>
          {item.label}
          {'badge' in item && item.badge && (
            <span style={{ marginLeft: 'auto', width: 7, height: 7, borderRadius: '50%', background: 'var(--red)', boxShadow: '0 0 6px rgba(239,68,68,0.7)' }}/>
          )}
        </Link>
      )
    }
    return (
      <Link to={item.path} style={{
        display: 'flex', alignItems: 'center', gap: 6,
        padding: isTablet ? '0 8px' : '0 12px',
        color: active ? 'var(--blue)' : 'var(--text-2)',
        fontSize: isTablet ? 12 : 13, fontWeight: active ? 600 : 400,
        textDecoration: 'none', whiteSpace: 'nowrap',
        borderBottom: `2px solid ${active ? 'var(--blue)' : 'transparent'}`,
        alignSelf: 'stretch',
      }}
        onMouseEnter={e => { if (!active) (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)' }}
        onMouseLeave={e => { if (!active) (e.currentTarget as HTMLElement).style.background = 'transparent' }}
      >
        <span style={{ opacity: active ? 1 : 0.7 }}>{item.icon}</span>
        {!isTablet && item.label}
        {'badge' in item && item.badge && (
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--red)', boxShadow: '0 0 6px rgba(239,68,68,0.7)', flexShrink: 0 }}/>
        )}
      </Link>
    )
  }

  return (
    <>
      <header style={{
        height: 56, background: 'var(--bg-surface)', borderBottom: '0.5px solid var(--border)',
        display: 'flex', alignItems: 'stretch', padding: '0 16px',
        position: 'sticky', top: 0, zIndex: 100, flexShrink: 0,
      }}>

        {/* ── Logo ── */}
        <Link to="/dashboard" style={{
          display: 'flex', alignItems: 'center', gap: 10,
          paddingRight: 14, marginRight: 8,
          borderRight: isMobile ? 'none' : '0.5px solid var(--border)',
          textDecoration: 'none', flexShrink: 0,
        }}>
          <div style={{
            width: 32, height: 32, borderRadius: 8, flexShrink: 0,
            background: 'linear-gradient(135deg, #1d4ed8 0%, #3b82f6 100%)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: '0 0 12px rgba(59,130,246,0.45)',
          }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            </svg>
          </div>
          {!isMobile && (
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-1)', lineHeight: 1.2 }}>PPE Monitor</div>
              <div style={{ fontSize: 10, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 4 }}>
                <StatusDot color={livePipelineReady === false ? 'var(--amber)' : 'var(--green)'} pulse />
                {livePipelineReady === false ? ' Degraded' : ' Live'}
              </div>
            </div>
          )}
        </Link>

        {/* ── Desktop / Tablet nav links ── */}
        {!isMobile && (
          <nav style={{ display: 'flex', alignItems: 'stretch', gap: 2, flex: 1 }}>
            {allNav.map(item => <NavLink key={item.path} item={item} />)}
          </nav>
        )}

        {/* ── Mobile: page title in center ── */}
        {isMobile && (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, fontWeight: 700, color: 'var(--text-1)' }}>
            {allNav.find(n => pathname.startsWith(n.path))?.label ?? 'PPE Monitor'}
          </div>
        )}

        {/* ── Right controls ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 8, paddingLeft: isMobile ? 0 : 12, borderLeft: isMobile ? 'none' : '0.5px solid var(--border)' }}>

          {/* Live clock — hide on mobile */}
          {!isMobile && (
            <div title={wsStatus.title} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 7, background: 'var(--bg-card)', border: '0.5px solid var(--border)' }}>
              <StatusDot color={wsStatus.color} pulse={wsStatus.pulse} />
              <span style={{ fontSize: 11, color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>WS</span>
              <LiveClock />
            </div>
          )}

          {/* System dots — desktop only */}
          {bp === 'desktop' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '0 4px' }}>
              {[{ label: 'LIVE', color: livePipelineReady === false ? 'var(--red)' : 'var(--green)' }, { label: 'DB', color: systemEntries[1].color }].map(s => (
                <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-3)' }}>
                  <StatusDot color={s.color} /> {s.label}
                </div>
              ))}
            </div>
          )}

          {/* Theme toggle */}
          <button onClick={toggle} title={isDark ? 'Light mode' : 'Dark mode'} style={{
            width: 32, height: 32, borderRadius: 7,
            background: 'var(--bg-card)', border: '0.5px solid var(--border-md)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--text-3)', cursor: 'pointer', flexShrink: 0,
          }}>
            {isDark
              ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
              : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
            }
          </button>

          {/* User avatar — desktop shows dropdown, mobile shows nothing (in drawer) */}
          {!isMobile && (
            <div ref={menuRef} style={{ position: 'relative' }}>
              <button onClick={() => setUserMenuOpen(o => !o)} style={{
                display: 'flex', alignItems: 'center', gap: 7, padding: '4px 8px',
                borderRadius: 7, border: 'none', background: userMenuOpen ? 'var(--bg-hover)' : 'transparent', cursor: 'pointer',
              }}
                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'}
                onMouseLeave={e => { if (!userMenuOpen) (e.currentTarget as HTMLElement).style.background = 'transparent' }}
              >
                <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'var(--blue-dim)', border: '1.5px solid rgba(59,130,246,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, fontWeight: 700, color: 'var(--blue)' }}>{initials}</div>
                {!isTablet && (
                  <div style={{ textAlign: 'left', lineHeight: 1.2 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-1)' }}>{user?.full_name?.split(' ')[0] ?? 'Admin'}</div>
                    <div style={{ fontSize: 10, color: 'var(--text-3)', textTransform: 'capitalize' }}>{user?.role ?? 'admin'}</div>
                  </div>
                )}
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2.5" style={{ flexShrink: 0, transform: userMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}><polyline points="6 9 12 15 18 9"/></svg>
              </button>

              {userMenuOpen && (
                <div style={{
                  position: 'absolute', top: 'calc(100% + 8px)', right: 0,
                  background: 'var(--bg-card)', border: '0.5px solid var(--border-lg)',
                  borderRadius: 12, minWidth: 210,
                  boxShadow: '0 12px 40px rgba(0,0,0,0.4)', zIndex: 200, overflow: 'hidden',
                  animation: 'fade-in 0.15s ease both',
                }}>
                  <div style={{ padding: '14px 16px', borderBottom: '0.5px solid var(--border)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--blue-dim)', border: '1.5px solid rgba(59,130,246,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 700, color: 'var(--blue)', flexShrink: 0 }}>{initials}</div>
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{user?.full_name ?? 'Safety Admin'}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-3)' }}>{user?.email ?? ''}</div>
                      </div>
                    </div>
                    <div style={{ marginTop: 10 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 9px', borderRadius: 99, background: user?.role === 'admin' ? 'var(--purple-dim)' : 'var(--blue-dim)', color: user?.role === 'admin' ? 'var(--purple)' : 'var(--blue)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{user?.role ?? 'admin'}</span>
                    </div>
                  </div>
                  <div style={{ padding: '10px 16px', borderBottom: '0.5px solid var(--border)' }}>
                    <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>System</div>
                    {systemEntries.map(s => (
                      <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                        <StatusDot color={s.color} />
                        <div><div style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-2)' }}>{s.label}</div><div style={{ fontSize: 10, color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>{s.sub}</div></div>
                      </div>
                    ))}
                  </div>
                  <div style={{ padding: '6px' }}>
                    <button onClick={() => { clearAuth(); setUserMenuOpen(false) }} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', borderRadius: 8, border: 'none', background: 'transparent', color: 'var(--red)', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}
                      onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--red-dim)'}
                      onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
                      Sign out
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Mobile: hamburger */}
          {isMobile && (
            <button onClick={() => setDrawerOpen(true)} style={{ width: 32, height: 32, borderRadius: 7, background: 'var(--bg-card)', border: '0.5px solid var(--border-md)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-2)', cursor: 'pointer', flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
            </button>
          )}
        </div>
      </header>

      {/* ── Mobile Drawer ─────────────────────────────────────── */}
      {isMobile && drawerOpen && (
        <>
          <div className="drawer-overlay" onClick={() => setDrawerOpen(false)}/>
          <div className="drawer">
            {/* Drawer header */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px', borderBottom: '0.5px solid var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 32, height: 32, borderRadius: 8, background: 'linear-gradient(135deg,#1d4ed8,#3b82f6)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                </div>
                <div style={{ fontSize: 14, fontWeight: 700 }}>PPE Monitor</div>
              </div>
              <button onClick={() => setDrawerOpen(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-3)', fontSize: 20, lineHeight: 1, padding: 4 }}>✕</button>
            </div>

            {/* User info */}
            <div style={{ padding: '14px 20px', borderBottom: '0.5px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--blue-dim)', border: '1.5px solid rgba(59,130,246,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 700, color: 'var(--blue)', flexShrink: 0 }}>{initials}</div>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{user?.full_name ?? 'Safety Admin'}</div>
                <div style={{ fontSize: 11, color: 'var(--text-3)', textTransform: 'capitalize' }}>{user?.role ?? 'admin'}</div>
              </div>
            </div>

            {/* Nav links */}
            <nav style={{ flex: 1, padding: '10px 0', overflowY: 'auto' }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-4)', letterSpacing: '0.1em', padding: '8px 20px', textTransform: 'uppercase' }}>Navigation</div>
              {allNav.map(item => <NavLink key={item.path} item={item} inDrawer />)}
            </nav>

            {/* System status in drawer */}
            <div style={{ padding: '12px 20px', borderTop: '0.5px solid var(--border)' }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>System</div>
              {systemEntries.map(s => (
                <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <StatusDot color={s.color} />
                  <div><div style={{ fontSize: 12, color: 'var(--text-2)' }}>{s.label}</div><div style={{ fontSize: 10, color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>{s.sub}</div></div>
                </div>
              ))}
              <button onClick={() => { clearAuth(); setDrawerOpen(false) }} style={{ marginTop: 8, width: '100%', display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', borderRadius: 8, border: 'none', background: 'var(--red-dim)', color: 'var(--red)', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
                Sign out
              </button>
            </div>
          </div>
        </>
      )}
    </>
  )
}
