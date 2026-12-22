import { readdir, realpath, rm, unlink } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

/**
 * Local media volume shared with inference. Inference writes
 * MEDIA_DIR/<camera_id>/<stem>.<ext> and reports `/api/media/<camera_id>/<stem>.<ext>`;
 * the backend stores that relative URL as-is and maps it back to a file here.
 */
export const MEDIA_URL_PREFIX = '/api/media/'

const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/
const MAX_SEGMENTS = 4

export const MEDIA_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

export function mediaRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.MEDIA_DIR?.trim()
  if (configured) return resolve(configured)
  if (env.NODE_ENV === 'production') {
    throw new Error('MEDIA_DIR is required in production')
  }
  // Local dev: inference runs from inference/ with its default MEDIA_DIR=media.
  return resolve(process.cwd(), '..', 'inference', 'media')
}

function isSafeSegment(segment: string): boolean {
  return SAFE_SEGMENT.test(segment) && !segment.includes('..')
}

/** Splits a relative media key into validated segments, or null when unsafe. */
export function parseMediaKey(key: string): string[] | null {
  if (!key || key.includes('\0') || key.includes('\\')) return null
  const segments = key.split('/')
  if (segments.length < 1 || segments.length > MAX_SEGMENTS) return null
  return segments.every(isSafeSegment) ? segments : null
}

/** Absolute path for a relative media key, guaranteed to stay inside `root`. */
export function resolveMediaKey(key: string, root: string = mediaRoot()): string | null {
  const segments = parseMediaKey(key)
  if (!segments) return null
  const absolute = resolve(root, ...segments)
  return absolute.startsWith(root + sep) ? absolute : null
}

/** Relative key for a stored media URL (`/api/media/...` or an absolute URL with that path). */
export function mediaKeyFromUrl(url: string | null | undefined): string | null {
  const raw = url?.trim()
  if (!raw) return null
  let pathname = raw
  if (/^https?:\/\//i.test(raw)) {
    try {
      pathname = new URL(raw).pathname
    } catch {
      return null
    }
  }
  pathname = pathname.split(/[?#]/)[0]
  if (!pathname.startsWith(MEDIA_URL_PREFIX)) return null
  let key: string
  try {
    key = decodeURIComponent(pathname.slice(MEDIA_URL_PREFIX.length))
  } catch {
    return null
  }
  return parseMediaKey(key) ? key : null
}

export function mediaContentType(key: string): string | null {
  return MEDIA_CONTENT_TYPES[extname(key).toLowerCase()] ?? null
}

/** Resolves symlinks and re-checks containment; null when the file is missing or escapes root. */
export async function realMediaPath(key: string, root: string = mediaRoot()): Promise<string | null> {
  const candidate = resolveMediaKey(key, root)
  if (!candidate) return null
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(candidate)])
    return realFile.startsWith(realRoot + sep) ? realFile : null
  } catch {
    return null
  }
}

/** Deletes the file behind a stored media URL. Returns true when a file was removed. */
export async function deleteMediaByUrl(
  url: string | null | undefined,
  root: string = mediaRoot(),
): Promise<boolean> {
  const key = mediaKeyFromUrl(url)
  const path = key ? resolveMediaKey(key, root) : null
  if (!path) return false
  try {
    await unlink(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Deletes every file in MEDIA_DIR/<cameraId>/ except `keepKeys`.
 * Returns the number of files removed.
 */
export async function purgeCameraMediaDir(
  cameraId: string,
  keepKeys: ReadonlySet<string>,
  root: string = mediaRoot(),
): Promise<number> {
  const dir = resolveMediaKey(cameraId, root)
  if (!dir) return 0
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  let removed = 0
  for (const name of entries) {
    const key = `${cameraId}/${name}`
    if (keepKeys.has(key) || !parseMediaKey(key)) continue
    await rm(resolve(dir, name), { force: true })
    removed += 1
  }
  return removed
}
