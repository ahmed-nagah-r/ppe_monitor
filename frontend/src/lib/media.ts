import { useEffect, useState } from 'react'
import { apiBaseUrl } from '../config/runtimeEnv.js'
import { useAuth } from './auth'

/** Backend-served media (snapshots, clips, thumbnails) lives under this auth-gated prefix. */
const AUTHED_MEDIA_PREFIX = '/api/'

/** Backend origin without the trailing `/api`, or '' for same-origin deployments. */
function apiOrigin(): string {
  return apiBaseUrl.endsWith('/api') ? apiBaseUrl.slice(0, -'/api'.length) : apiBaseUrl
}

export function isAuthedMediaUrl(url: string): boolean {
  return url.startsWith(AUTHED_MEDIA_PREFIX)
}

/** Absolute URL for a media reference; legacy absolute http(s) URLs pass through unchanged. */
export function resolveMediaUrl(url: string): string {
  return isAuthedMediaUrl(url) ? `${apiOrigin()}${url}` : url
}

/**
 * Fetch an auth-gated media file into an object URL. `<img>`/`<video>` cannot send an
 * Authorization header, and the cookie alone is not sent cross-origin without credentials.
 * The caller owns the returned URL and must revoke it.
 */
export async function fetchAuthedMediaObjectUrl(
  url: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(resolveMediaUrl(url), {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    credentials: 'include',
    signal,
  })
  if (!res.ok) throw new Error(`Media request failed: ${res.status}`)
  return URL.createObjectURL(await res.blob())
}

export type AuthedMediaSrc = {
  src: string | undefined
  loading: boolean
  error: string | null
}

type LoadedMedia = { url: string; src?: string; error?: string }

/** Displayable `src` for a media URL, loading auth-gated paths through `fetch` as a blob. */
export function useAuthedMediaSrc(url: string | null | undefined): AuthedMediaSrc {
  const { token } = useAuth()
  const [loaded, setLoaded] = useState<LoadedMedia | null>(null)
  const needsFetch = Boolean(url && isAuthedMediaUrl(url))

  useEffect(() => {
    if (!url || !needsFetch) return
    const controller = new AbortController()
    let objectUrl: string | undefined
    fetchAuthedMediaObjectUrl(url, token, controller.signal)
      .then((created) => {
        objectUrl = created
        setLoaded({ url, src: created })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setLoaded({ url, error: err instanceof Error ? err.message : 'Failed to load media' })
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url, needsFetch, token])

  if (!url) return { src: undefined, loading: false, error: null }
  if (!needsFetch) return { src: url, loading: false, error: null }
  const current = loaded?.url === url ? loaded : null
  return {
    src: current?.src,
    loading: current === null,
    error: current?.error ?? null,
  }
}

const OPENED_MEDIA_REVOKE_MS = 60_000

/** Open a media URL in a new tab, fetching auth-gated paths with the session token first. */
export async function openMediaInNewTab(url: string, token: string | null): Promise<void> {
  if (!isAuthedMediaUrl(url)) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  // Open synchronously so popup blockers attribute the window to the user's click.
  const tab = window.open('', '_blank')
  try {
    const objectUrl = await fetchAuthedMediaObjectUrl(url, token)
    if (tab) tab.location.href = objectUrl
    else window.location.assign(objectUrl)
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), OPENED_MEDIA_REVOKE_MS)
  } catch (err) {
    tab?.close()
    throw err
  }
}
