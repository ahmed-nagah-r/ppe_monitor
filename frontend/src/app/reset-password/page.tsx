import React, { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Btn, TextInput, useToast } from '../../components/ui'
import { authApi } from '../../lib/api'
import { passwordPolicyError, PASSWORD_MIN_LENGTH } from '../../lib/api/auth.api'

export default function ResetPasswordPage() {
  const [searchParams] = useSearchParams()
  const [newPassword, setNewPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [done, setDone] = useState(false)
  const { toast } = useToast()
  const token = searchParams.get('token')

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token) { toast.error('Missing reset token'); return }
    const policyError = passwordPolicyError(newPassword)
    if (policyError) { toast.error(policyError); return }
    setLoading(true)
    try {
      await authApi.resetPassword({ token, new_password: newPassword })
      setDone(true)
      toast.success('Password reset successfully')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Reset failed')
    } finally { setLoading(false) }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-base)', padding: 24 }}>
      <div style={{ width: '100%', maxWidth: 400 }}>
        <div style={{ textAlign: 'center', marginBottom: 32 }}>
          <div style={{ width: 56, height: 56, borderRadius: 14, background: 'linear-gradient(135deg,#1d4ed8,#3b82f6)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          </div>
          <div style={{ fontSize: 22, fontWeight: 800, color: 'var(--text-1)' }}>Reset Password</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 6 }}>Enter your new password below</div>
        </div>

        {done ? (
          <div style={{ background: 'var(--green-dim)', border: '0.5px solid var(--green)44', borderRadius: 'var(--r-lg)', padding: 24, textAlign: 'center' }}>
            <div style={{ fontSize: 28, marginBottom: 10 }}>✅</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--green)', marginBottom: 6 }}>Password reset successfully</div>
            <Link to="/login" style={{ color: 'var(--blue)', fontSize: 13 }}>← Back to sign in</Link>
          </div>
        ) : (
          <div style={{ background: 'var(--bg-card)', border: '0.5px solid var(--border)', borderRadius: 'var(--r-lg)', padding: 28 }}>
            <form onSubmit={onSubmit}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <TextInput label="New Password" type="password" value={newPassword} onChange={setNewPassword} placeholder={`Min. ${PASSWORD_MIN_LENGTH} characters`} />
                <Btn type="submit" variant="primary" style={{ width: '100%', justifyContent: 'center', padding: '10px' }} disabled={loading}>
                  {loading ? 'Resetting…' : 'Reset Password'}
                </Btn>
                <Link to="/login" style={{ color: 'var(--text-3)', fontSize: 12, textAlign: 'center' }}>← Back to sign in</Link>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  )
}
