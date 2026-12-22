import React, { createContext, useCallback, useContext, useMemo, useState } from 'react'

export interface AuthUser {
  id: string
  full_name: string
  email: string
  role: 'admin' | 'supervisor'
  is_active: boolean
  force_password_change: boolean
}

interface AuthState {
  user: AuthUser | null
  token: string | null
}

interface AuthContextValue extends AuthState {
  setAuth: (state: AuthState) => void
  clearAuth: () => void
}

const AuthContext = createContext<AuthContextValue>({
  user: null, token: null,
  setAuth: () => {}, clearAuth: () => {},
})

const STORAGE_KEY = 'ppe-auth'

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [auth, setAuthState] = useState<AuthState>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      return saved ? (JSON.parse(saved) as AuthState) : { user: null, token: null }
    } catch { return { user: null, token: null } }
  })

  const setAuth = useCallback((state: AuthState) => {
    setAuthState(state)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  }, [])

  const clearAuth = useCallback(() => {
    setAuthState({ user: null, token: null })
    localStorage.removeItem(STORAGE_KEY)
  }, [])

  const value = useMemo(() => ({ ...auth, setAuth, clearAuth }), [auth, setAuth, clearAuth])

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
