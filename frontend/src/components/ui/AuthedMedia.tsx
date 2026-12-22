import React from 'react'
import { useAuth } from '../../lib/auth'
import { isAuthedMediaUrl, openMediaInNewTab, resolveMediaUrl, useAuthedMediaSrc } from '../../lib/media'
import { useToast } from './index'

type ImgProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & { src: string | null | undefined }

export function AuthedImage({ src, alt, ...rest }: ImgProps) {
  const media = useAuthedMediaSrc(src)
  if (media.error) return <MediaPlaceholder text="Snapshot unavailable" />
  if (!media.src) return <MediaPlaceholder text="Loading…" />
  return <img src={media.src} alt={alt} {...rest} />
}

type VideoProps = Omit<React.VideoHTMLAttributes<HTMLVideoElement>, 'src' | 'poster'> & {
  src: string | null | undefined
  poster?: string | null
}

export function AuthedVideo({ src, poster, ...rest }: VideoProps) {
  const video = useAuthedMediaSrc(src)
  const posterMedia = useAuthedMediaSrc(poster)
  if (video.error) return <MediaPlaceholder text="Video unavailable" />
  if (!video.src) return <MediaPlaceholder text="Loading…" />
  return <video src={video.src} poster={posterMedia.src} {...rest} />
}

type LinkProps = Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { href: string }

/** Anchor that opens auth-gated media via a blob URL (plain links cannot carry the bearer token). */
export function AuthedMediaLink({ href, children, onClick, ...rest }: LinkProps) {
  const { token } = useAuth()
  const { toast } = useToast()

  function handleClick(e: React.MouseEvent<HTMLAnchorElement>) {
    onClick?.(e)
    if (e.defaultPrevented || !isAuthedMediaUrl(href)) return
    e.preventDefault()
    openMediaInNewTab(href, token).catch((err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to open media')
    })
  }

  return (
    <a href={resolveMediaUrl(href)} target="_blank" rel="noreferrer" onClick={handleClick} {...rest}>
      {children}
    </a>
  )
}

function MediaPlaceholder({ text }: { text: string }) {
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-3)', fontSize: 12 }}>
      {text}
    </div>
  )
}
