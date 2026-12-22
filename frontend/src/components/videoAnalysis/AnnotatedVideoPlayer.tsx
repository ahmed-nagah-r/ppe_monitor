import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Card, CardHeader } from '../ui'
import { drawFrameAnnotations } from '../../lib/videoAnalysis/drawAnnotations'
import type { InferenceDetectResponseDto } from '../../lib/inference/types'
import { displayPpe } from '../../lib/ppeLabels'

type BoundVideoElement = HTMLVideoElement & { _onMeta?: () => void; _onErr?: () => void }

type Props = {
  videoSrc: string
  frameResults: InferenceDetectResponseDto[]
  requiredPpe: string[]
  sampleFps: number
}

export function AnnotatedVideoPlayer({
  videoSrc,
  frameResults,
  requiredPpe,
  sampleFps,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const [activeIdx, setActiveIdx] = useState(0)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  const frameIndexForTime = useCallback(
    (timeSec: number) => {
      if (frameResults.length === 0) return 0
      const idx = Math.floor(timeSec * sampleFps)
      return Math.min(frameResults.length - 1, Math.max(0, idx))
    },
    [frameResults.length, sampleFps],
  )

  const paintOverlay = useCallback(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas || video.videoWidth <= 0 || video.videoHeight <= 0) return

    const rect = video.getBoundingClientRect()
    const vw = video.videoWidth
    const vh = video.videoHeight
    const scale = Math.min(rect.width / vw, rect.height / vh)
    const dw = vw * scale
    const dh = vh * scale
    const ox = (rect.width - dw) / 2
    const oy = (rect.height - dh) / 2

    canvas.width = Math.round(dw)
    canvas.height = Math.round(dh)
    canvas.style.width = `${dw}px`
    canvas.style.height = `${dh}px`
    canvas.style.left = `${ox}px`
    canvas.style.top = `${oy}px`

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)

    const scaleX = dw / vw
    const scaleY = dh / vh
    const idx = frameIndexForTime(video.currentTime)
    setActiveIdx(idx)
    const frame = frameResults[idx]
    if (!frame?.detections?.length) return

    drawFrameAnnotations(ctx, frame.detections, requiredPpe, scaleX, scaleY)
  }, [frameResults, frameIndexForTime, requiredPpe])

  const bindVideo = useCallback(
    (el: HTMLVideoElement | null) => {
      const prev = videoRef.current
      if (prev && prev !== el) {
        prev.removeEventListener('timeupdate', paintOverlay)
        prev.removeEventListener('seeked', paintOverlay)
        const bound = prev as BoundVideoElement
        if (bound._onMeta) prev.removeEventListener('loadedmetadata', bound._onMeta)
        if (bound._onErr) prev.removeEventListener('error', bound._onErr)
      }
      videoRef.current = el
      if (!el) return

      const onMeta = () => {
        setVideoError(null)
        setReady(true)
        paintOverlay()
      }
      const onErr = () => {
        const code = el.error?.code
        setReady(false)
        setVideoError(
          code === MediaError.MEDIA_ERR_DECODE
            ? 'This file cannot play in the browser. Wait for the server preview after analysis completes.'
            : 'Video failed to load.',
        )
      }
      ;(el as BoundVideoElement)._onMeta = onMeta
      ;(el as BoundVideoElement)._onErr = onErr

      el.addEventListener('timeupdate', paintOverlay)
      el.addEventListener('seeked', paintOverlay)
      el.addEventListener('loadedmetadata', onMeta)
      el.addEventListener('error', onErr)
      if (el.readyState >= 1) onMeta()
    },
    [paintOverlay],
  )

  useEffect(() => {
    setVideoError(null)
    setReady(false)
  }, [videoSrc])

  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const ro = new ResizeObserver(() => paintOverlay())
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [paintOverlay])

  useEffect(() => {
    paintOverlay()
  }, [frameResults, paintOverlay, ready])

  return (
    <Card>
      <CardHeader
        title="Annotated playback"
        subtitle="Green = PPE found · Red = missing · synced to sampled frames"
      />
      <div style={{ padding: '12px 16px 16px' }}>
        <div
          ref={wrapRef}
          style={{
            position: 'relative',
            width: '100%',
            maxWidth: '100%',
            borderRadius: 'var(--r-sm)',
            overflow: 'hidden',
            background: '#000',
          }}
        >
          <video
            key={videoSrc}
            ref={bindVideo}
            src={videoSrc}
            controls
            playsInline
            preload="metadata"
            style={{
              width: '100%',
              display: 'block',
              maxHeight: 'min(70vh, 720px)',
              objectFit: 'contain',
            }}
          />
          <canvas
            ref={canvasRef}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              pointerEvents: 'none',
            }}
          />
        </div>

        {videoError && (
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--red)' }}>{videoError}</div>
        )}

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 12,
            marginTop: 12,
            fontSize: 12,
            color: 'var(--text-2)',
          }}
        >
          <span>
            Frame <strong>{activeIdx + 1}</strong> / {frameResults.length}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: 2,
                background: '#22c55e',
                display: 'inline-block',
              }}
            />
            Found
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: 2,
                background: '#ef4444',
                display: 'inline-block',
              }}
            />
            Missing
          </span>
          {requiredPpe.length > 0 && (
            <span>Required: {requiredPpe.map(displayPpe).join(', ')}</span>
          )}
        </div>
      </div>
    </Card>
  )
}
