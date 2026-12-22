export type UserRole = 'admin' | 'supervisor'

export type ManagedUserDto = {
  id: string
  full_name: string
  email: string
  role: UserRole
  is_active: boolean
  force_password_change?: boolean
  email_verified?: boolean
  created_at: string
  /** Admin views only (GET /api/users, GET /api/users/:id). */
  locked_until?: string | null
  erased_at?: string | null
}

export type LoginResponseDto = {
  token: string
  user: ManagedUserDto
}
