import { NextFunction, Request, Response } from 'express'

type ValidationResult = { ok: true } | { ok: false; error: string }
type Validator = (body: unknown) => ValidationResult

function ok(): ValidationResult {
  return { ok: true }
}

function fail(error: string): ValidationResult {
  return { ok: false, error }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalStringOrNull(value: unknown): boolean {
  return typeof value === 'undefined' || typeof value === 'string' || value === null
}

function isOptionalBoolean(value: unknown): boolean {
  return typeof value === 'undefined' || typeof value === 'boolean'
}

function isOptionalUuid(value: unknown): boolean {
  return (
    typeof value === 'undefined' ||
    value === null ||
    (typeof value === 'string' && value.trim().length > 0)
  )
}

function validateByBody(validator: Validator) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = validator(req.body)
    if (!result.ok) {
      res.status(400).json({ error: result.error })
      return
    }
    next()
  }
}

const VALID_PPE = new Set(['helmet', 'vest', 'gloves', 'goggles', 'boots'])
const VALID_CAMERA_STATUS = new Set(['active', 'inactive', 'error'])

const validateLoginBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.email) || !isNonEmptyString(obj.password)) {
    return fail('email and password are required')
  }
  return ok()
}

const validatePasswordBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.new_password)) {
    return fail('new_password is required')
  }
  return ok()
}

const validateTokenAndPasswordBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.token) || !isNonEmptyString(obj.new_password)) {
    return fail('token and new_password are required')
  }
  return ok()
}

const validateTokenBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.token)) {
    return fail('token is required')
  }
  return ok()
}

const validateEmailBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.email)) {
    return fail('email is required')
  }
  return ok()
}

const validateCreateUserBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.full_name) || !isNonEmptyString(obj.email) || !isNonEmptyString(obj.role)) {
    return fail('full_name, email, and role are required')
  }
  if (!['admin', 'supervisor'].includes(String(obj.role))) {
    return fail('role must be admin or supervisor')
  }
  return ok()
}

const validateUpdateUserBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (typeof obj.full_name === 'undefined' && typeof obj.role === 'undefined' && typeof obj.is_active === 'undefined') {
    return fail('at least one of full_name, role, or is_active is required')
  }
  if (!isOptionalStringOrNull(obj.full_name) || !isOptionalStringOrNull(obj.role) || !isOptionalBoolean(obj.is_active)) {
    return fail('invalid user update payload')
  }
  if (typeof obj.role === 'string' && !['admin', 'supervisor'].includes(obj.role)) {
    return fail('role must be admin or supervisor')
  }
  return ok()
}

function validateCameraBody(requireName: boolean): Validator {
  return (body) => {
    const obj = asRecord(body)
    if (!obj) return fail('Body must be a JSON object')
    if (requireName && !isNonEmptyString(obj.name)) {
      return fail('name is required')
    }
    if (!isOptionalUuid(obj.zone_id) || !isOptionalStringOrNull(obj.name) || !isOptionalStringOrNull(obj.rtsp_url)) {
      return fail('invalid camera payload')
    }
    if (typeof obj.inference_fps !== 'undefined') {
      const fps = Number(obj.inference_fps)
      if (!Number.isInteger(fps) || fps < 1 || fps > 5) {
        return fail('inference_fps must be an integer between 1 and 5')
      }
    }
    if (typeof obj.detection_confidence !== 'undefined' && obj.detection_confidence !== null) {
      const threshold = Number(obj.detection_confidence)
      if (!Number.isFinite(threshold) || threshold < 0.05 || threshold > 1.0) {
        return fail('detection_confidence must be between 0.05 and 1.0')
      }
    }
    if (typeof obj.status === 'string' && !VALID_CAMERA_STATUS.has(obj.status)) {
      return fail('status must be active, inactive, or error')
    }
    return ok()
  }
}

function validateZoneBody(requireName: boolean): Validator {
  return (body) => {
    const obj = asRecord(body)
    if (!obj) return fail('Body must be a JSON object')
    if (requireName && !isNonEmptyString(obj.name)) {
      return fail('name is required')
    }
    if (!isOptionalStringOrNull(obj.name) || !isOptionalStringOrNull(obj.description) || !isOptionalBoolean(obj.is_active)) {
      return fail('invalid zone payload')
    }
    if (typeof obj.required_ppe !== 'undefined') {
      if (!Array.isArray(obj.required_ppe)) {
        return fail('required_ppe must be an array')
      }
      const invalid = obj.required_ppe.some((item) => typeof item !== 'string' || !VALID_PPE.has(item.toLowerCase()))
      if (invalid) {
        return fail('required_ppe contains unsupported PPE values')
      }
    }
    return ok()
  }
}

const validateCreateViolationBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  const hasDelta = Array.isArray(obj.delta_missing_ppe) && obj.delta_missing_ppe.length > 0
  const hasMissing = Array.isArray(obj.missing_ppe) && obj.missing_ppe.length > 0
  if (!hasDelta && !hasMissing) {
    return fail('missing_ppe or delta_missing_ppe must be a non-empty array')
  }
  const ppeList = hasDelta ? obj.delta_missing_ppe : obj.missing_ppe
  const invalid = (ppeList as unknown[]).some(
    (item) => typeof item !== 'string' || !VALID_PPE.has(item.toLowerCase()),
  )
  if (invalid) return fail('missing_ppe contains unsupported PPE values')
  if (hasDelta) {
    if (!isNonEmptyString(obj.track_id)) {
      return fail('track_id is required when delta_missing_ppe is provided')
    }
    if (!isNonEmptyString(obj.session_id)) {
      return fail('session_id is required when delta_missing_ppe is provided')
    }
    if (!isNonEmptyString(obj.event_id)) {
      return fail('event_id is required when delta_missing_ppe is provided')
    }
  }
  if (!isNonEmptyString(obj.snapshot_url)) {
    return fail('snapshot_url is required and must be a non-empty string')
  }
  if (typeof obj.event_id !== 'undefined' && obj.event_id !== null) {
    if (!isNonEmptyString(obj.event_id)) {
      return fail('event_id must be a non-empty string when provided')
    }
  }
  if (typeof obj.identity_fingerprint !== 'undefined' && obj.identity_fingerprint !== null) {
    const fp = String(obj.identity_fingerprint).trim()
    if (!/^[0-9a-fA-F]{16}$/.test(fp)) {
      return fail('identity_fingerprint must be a 16-character hex string when provided')
    }
  }
  return ok()
}

const validateUpdateViolationMediaBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  const fields = ['video_url', 'thumbnail_url', 'snapshot_url']
  const provided = fields.filter((field) => typeof obj[field] !== 'undefined')
  if (provided.length === 0) {
    return fail('at least one of video_url, thumbnail_url, snapshot_url is required')
  }
  for (const field of provided) {
    if (!isNonEmptyString(obj[field])) {
      return fail(`${field} must be a non-empty string`)
    }
  }
  return ok()
}

const validateBulkReviewBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!Array.isArray(obj.ids) || obj.ids.length === 0) {
    return fail('ids must be a non-empty array')
  }
  if (!['confirmed', 'dismissed'].includes(String(obj.status ?? ''))) {
    return fail('status must be confirmed or dismissed')
  }
  return ok()
}

const validateReviewBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!['confirmed', 'dismissed'].includes(String(obj.status ?? ''))) {
    return fail('status must be confirmed or dismissed')
  }
  return ok()
}

const validateSnapshotLockBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (typeof obj.snapshot_locked !== 'boolean') {
    return fail('snapshot_locked must be boolean')
  }
  return ok()
}

const validateCreateWebhookBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (!isNonEmptyString(obj.name) || !isNonEmptyString(obj.url)) {
    return fail('name and url are required')
  }
  if (!isOptionalStringOrNull(obj.secret) || !isOptionalBoolean(obj.is_active)) {
    return fail('invalid webhook payload')
  }
  return ok()
}

const validateUpdateWebhookBody: Validator = (body) => {
  const obj = asRecord(body)
  if (!obj) return fail('Body must be a JSON object')
  if (
    typeof obj.name === 'undefined' &&
    typeof obj.url === 'undefined' &&
    typeof obj.secret === 'undefined' &&
    typeof obj.is_active === 'undefined'
  ) {
    return fail('at least one webhook field is required')
  }
  if (!isOptionalStringOrNull(obj.name) || !isOptionalStringOrNull(obj.url) || !isOptionalStringOrNull(obj.secret) || !isOptionalBoolean(obj.is_active)) {
    return fail('invalid webhook payload')
  }
  return ok()
}

export const validateLogin = validateByBody(validateLoginBody)
export const validateChangePassword = validateByBody(validatePasswordBody)
export const validateVerifyEmail = validateByBody(validateTokenBody)
export const validateSetupAccount = validateByBody(validateTokenAndPasswordBody)
export const validateResendInvite = validateByBody(validateEmailBody)
export const validateRequestPasswordReset = validateByBody(validateEmailBody)
export const validateResetPassword = validateByBody(validateTokenAndPasswordBody)
export const validateCreateUser = validateByBody(validateCreateUserBody)
export const validateUpdateUser = validateByBody(validateUpdateUserBody)

export const validateCreateCamera = validateByBody(validateCameraBody(true))
export const validateUpdateCamera = validateByBody(validateCameraBody(false))

export const validateCreateZone = validateByBody(validateZoneBody(true))
export const validateUpdateZone = validateByBody(validateZoneBody(false))

export const validateCreateViolation = validateByBody(validateCreateViolationBody)
export const validateUpdateViolationMedia = validateByBody(validateUpdateViolationMediaBody)
export const validateBulkReviewViolations = validateByBody(validateBulkReviewBody)
export const validateReviewViolation = validateByBody(validateReviewBody)
export const validateSnapshotLock = validateByBody(validateSnapshotLockBody)

export const validateCreateWebhook = validateByBody(validateCreateWebhookBody)
export const validateUpdateWebhook = validateByBody(validateUpdateWebhookBody)
