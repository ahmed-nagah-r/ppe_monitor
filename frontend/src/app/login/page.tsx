import React, { useState } from 'react'
import { useNavigate } from 'react-router'
import { useBreakpoint } from '../../lib/useBreakpoint'
import { useToast } from '../../components/ui'
import { authApi, hasApiUrl } from '../../lib/api'
import { isPendingInviteError, passwordPolicyError, PASSWORD_MIN_LENGTH } from '../../lib/api/auth.api'
import { useAuth, type AuthUser } from '../../lib/auth'
import type { LoginResponseDto } from '../../types'

function toAuthUser(user: LoginResponseDto['user']): AuthUser {
  return {
    id: user.id,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    is_active: user.is_active,
    force_password_change: Boolean(user.force_password_change),
  }
}

function Input({ label, type = 'text', value, onChange, placeholder, disabled }: {
  label: string; type?: string; value: string; onChange: (v: string) => void
  placeholder?: string; disabled?: boolean
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{label}</label>
      <input
        type={type} value={value} placeholder={placeholder} disabled={disabled}
        onChange={e => onChange(e.target.value)}
        style={{
          background: 'var(--bg-input)', border: '0.5px solid var(--border-md)',
          borderRadius: 8, padding: '10px 14px', color: 'var(--text-1)',
          fontSize: 14, fontFamily: 'var(--font-ui)', width: '100%',
          opacity: disabled ? 0.5 : 1,
        }}
      />
    </div>
  )
}

const features = [
  'Real-time violation detection via AI',
  'Multi-zone camera management',
  'Role-based access control (admin / supervisor)',
  'Webhook alerts & 90-day snapshot retention',
]

export default function LoginPage() {
  const navigate = useNavigate()
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const { setAuth } = useAuth()
  const { toast } = useToast()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [loading, setLoading] = useState(false)
  const [pendingToken, setPendingToken] = useState<string | null>(null)
  const [newPassword, setNewPassword] = useState('')
  const [requestingReset, setRequestingReset] = useState(false)
  const [invitePending, setInvitePending] = useState(false)
  const [resendingInvite, setResendingInvite] = useState(false)
  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setInvitePending(false)
    try {
      const result = await authApi.login({ email, password })
      if (result.user.force_password_change) {
        setPendingToken(result.token)
        toast.info('Please set a new password to continue.')
        return
      }
      setAuth({ user: toAuthUser(result.user), token: result.token })
      navigate('/dashboard')
    } catch (err) {
      setInvitePending(isPendingInviteError(err))
      toast.error(err instanceof Error ? err.message : 'Sign in failed')
    } finally { setLoading(false) }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault()
    if (!pendingToken) return
    const policyError = passwordPolicyError(newPassword)
    if (policyError) { toast.error(policyError); return }
    setLoading(true)
    try {
      const result = await authApi.changePassword(pendingToken, { new_password: newPassword })
      setAuth({ user: toAuthUser(result.user), token: pendingToken })
      toast.success('Password updated')
      navigate('/dashboard')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update password')
    } finally { setLoading(false) }
  }

  async function handleForgotPassword() {
    if (!email) { toast.error('Enter your email address first'); return }
    setRequestingReset(true)
    try {
      await authApi.requestPasswordReset({ email })
      toast.success('Reset link sent if the account exists.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to send reset link')
    } finally { setRequestingReset(false) }
  }

  async function handleResendInvite() {
    if (!email) { toast.error('Enter your email address first'); return }
    setResendingInvite(true)
    try {
      const res = await authApi.resendInvite({ email })
      toast.success(res?.message ?? 'If an unverified account exists, a new setup email was sent.')
      setInvitePending(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to resend setup email')
    } finally { setResendingInvite(false) }
  }

  function handleDemoLogin() {
    setAuth({
      user: { id: 'demo', full_name: 'Safety Admin', email: 'admin@demo.com', role: 'admin', is_active: true, force_password_change: false },
      token: crypto.randomUUID(),
    })
    navigate('/dashboard')
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', minHeight: '100vh' }}>

      {/* ── Left brand panel — hidden on mobile ── */}
      {!isMobile && (
        <div style={{ background: 'linear-gradient(150deg, #050e1f 0%, #1a3a8f 55%, #0f2060 100%)', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '60px 52px', position: 'relative', overflow: 'hidden' }}>
          {/* Grid overlay */}
          <div style={{ position: 'absolute', inset: 0, opacity: 0.05, backgroundImage: 'linear-gradient(rgba(255,255,255,0.6) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.6) 1px, transparent 1px)', backgroundSize: '36px 36px' }}/>
          {/* Glow */}
          <div style={{ position: 'absolute', top: '35%', left: '50%', transform: 'translate(-50%,-50%)', width: 320, height: 320, background: 'rgba(59,130,246,0.18)', borderRadius: '50%', filter: 'blur(90px)', pointerEvents: 'none' }}/>

          <div style={{ position: 'relative', zIndex: 1, maxWidth: 420, width: '100%' }}>
            {/* Logo */}
            <div style={{ marginBottom: 44 }}>
              <div style={{ width: 56, height: 56, borderRadius: 16, marginBottom: 22, background: 'rgba(255,255,255,0.12)', backdropFilter: 'blur(12px)', border: '1px solid rgba(255,255,255,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 40px rgba(59,130,246,0.35)' }}>
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              </div>
              <div style={{ fontSize: 30, fontWeight: 800, color: '#fff', letterSpacing: '-0.03em', lineHeight: 1.1, marginBottom: 10 }}>
                PPE Compliance<br/>Monitoring System
              </div>
              <div style={{ fontSize: 15, color: 'rgba(255,255,255,0.6)', lineHeight: 1.5 }}>
                AI-powered safety for industrial environments
              </div>
            </div>

            {/* Features */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {features.map(f => (
                <div key={f} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{ width: 20, height: 20, borderRadius: '50%', background: 'rgba(34,197,94,0.2)', border: '1px solid rgba(34,197,94,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <span style={{ color: '#22c55e', fontSize: 10, fontWeight: 800 }}>✓</span>
                  </div>
                  <span style={{ fontSize: 14, color: 'rgba(255,255,255,0.78)', lineHeight: 1.4 }}>{f}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── Right form panel ─────────────────────── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-base)', padding: isMobile ? '32px 20px' : '40px 52px' }}>
        <div style={{ width: '100%', maxWidth: 380 }}>

          <div style={{ marginBottom: 32 }}>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--text-1)', marginBottom: 6 }}>
              {pendingToken ? 'Set New Password' : 'Welcome back'}
            </div>
            <div style={{ fontSize: 14, color: 'var(--text-3)' }}>
              {pendingToken ? 'Choose a strong password to continue.' : 'Sign in to your monitoring dashboard'}
            </div>
          </div>

          <form onSubmit={pendingToken ? handleChangePassword : handleLogin}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {!pendingToken && (
                <Input label="Email" type="email" value={email} onChange={setEmail} placeholder="officer@company.com" />
              )}
              {pendingToken && (
                <div style={{ padding: '10px 14px', background: 'var(--blue-dim)', border: '0.5px solid rgba(59,130,246,0.3)', borderRadius: 8, fontSize: 13, color: 'var(--blue)' }}>
                  Signed in as {email}
                </div>
              )}

              {/* Password field with show/hide */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                  {pendingToken ? 'New Password' : 'Password'}
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showPw ? 'text' : 'password'}
                    value={pendingToken ? newPassword : password}
                    onChange={e => pendingToken ? setNewPassword(e.target.value) : setPassword(e.target.value)}
                    placeholder={pendingToken ? `Min. ${PASSWORD_MIN_LENGTH} characters` : '••••••••'}
                    style={{ background: 'var(--bg-input)', border: '0.5px solid var(--border-md)', borderRadius: 8, padding: '10px 40px 10px 14px', color: 'var(--text-1)', fontSize: 14, fontFamily: 'var(--font-ui)', width: '100%' }}
                  />
                  <button
                    type="button" onClick={() => setShowPw(s => !s)}
                    style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-3)', fontSize: 12, padding: 4 }}
                  >
                    {showPw ? '🙈' : '👁'}
                  </button>
                </div>
              </div>

              {!pendingToken && (
                <div style={{ textAlign: 'right', marginTop: -4 }}>
                  <button type="button" onClick={handleForgotPassword} disabled={requestingReset} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--blue)', fontSize: 12, fontWeight: 500, fontFamily: 'var(--font-ui)' }}>
                    {requestingReset ? 'Sending…' : 'Forgot password?'}
                  </button>
                </div>
              )}

              {!pendingToken && invitePending && (
                <div style={{ padding: '10px 14px', background: 'var(--amber-dim)', border: '0.5px solid rgba(245,158,11,0.35)', borderRadius: 8, fontSize: 12, color: 'var(--amber)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span>Your account setup is not finished. Need a new link?</span>
                  <button type="button" onClick={handleResendInvite} disabled={resendingInvite} style={{ background: 'none', border: 'none', cursor: resendingInvite ? 'not-allowed' : 'pointer', color: 'var(--blue)', fontSize: 12, fontWeight: 600, fontFamily: 'var(--font-ui)', whiteSpace: 'nowrap' }}>
                    {resendingInvite ? 'Sending…' : 'Resend setup email'}
                  </button>
                </div>
              )}

              {pendingToken && (
                <div style={{ fontSize: 11, color: 'var(--text-4)', marginTop: -6 }}>
                  At least {PASSWORD_MIN_LENGTH} characters; avoid common passwords.
                </div>
              )}

              {/* Primary CTA */}
              <button
                type="submit" disabled={loading}
                style={{
                  width: '100%', padding: '11px', marginTop: 4,
                  background: loading ? 'var(--blue-dim)' : 'var(--blue)',
                  color: loading ? 'var(--blue)' : '#fff',
                  border: 'none', borderRadius: 8, fontSize: 14, fontWeight: 600,
                  cursor: loading ? 'not-allowed' : 'pointer',
                  fontFamily: 'var(--font-ui)', transition: 'all 0.15s',
                  boxShadow: loading ? 'none' : '0 2px 12px rgba(59,130,246,0.35)',
                }}
              >
                {loading ? 'Please wait…' : pendingToken ? 'Set Password & Continue' : 'Sign In'}
              </button>

              {/* Demo mode */}
              {!hasApiUrl() && (
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '6px 0' }}>
                    <div style={{ flex: 1, height: '0.5px', background: 'var(--border-md)' }}/>
                    <span style={{ fontSize: 11, color: 'var(--text-4)' }}>or</span>
                    <div style={{ flex: 1, height: '0.5px', background: 'var(--border-md)' }}/>
                  </div>
                  <button
                    type="button" onClick={handleDemoLogin}
                    style={{
                      width: '100%', padding: '10px', background: 'var(--bg-surface)',
                      border: '0.5px solid var(--border-md)', borderRadius: 8,
                      color: 'var(--text-2)', fontSize: 13, fontWeight: 500,
                      cursor: 'pointer', fontFamily: 'var(--font-ui)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                    }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'; (e.currentTarget as HTMLElement).style.color = 'var(--text-1)' }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = 'var(--bg-surface)'; (e.currentTarget as HTMLElement).style.color = 'var(--text-2)' }}
                  >
                    🚀 Continue in Demo Mode
                  </button>
                  <p style={{ fontSize: 11, color: 'var(--text-4)', textAlign: 'center', marginTop: 8 }}>
                    Set VITE_API_BASE_URL to connect a backend
                  </p>
                </div>
              )}
            </div>
          </form>

          {/* Security note */}
          <div style={{ marginTop: 28, padding: '11px 14px', background: 'var(--bg-surface)', borderRadius: 8, border: '0.5px solid var(--border)', display: 'flex', alignItems: 'center', gap: 9 }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-4)" strokeWidth="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            <span style={{ fontSize: 12, color: 'var(--text-4)' }}>Protected by enterprise-grade JWT authentication</span>
          </div>
        </div>
      </div>
    </div>
  )
}
