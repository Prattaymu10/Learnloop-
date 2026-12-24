import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'

export interface PlayerCaption {
  language: string
  label: string
  src: string
}

/**
 * Protected HLS player (Phase 3, Module 2/3). Uses hls.js (loaded client-side
 * only) to play the signed master playlist issued by `GET /lessons/:id/playback`
 * and exposes WebVTT caption tracks returned with the playback session.
 */
export function VideoPlayer({
  src,
  poster,
  captions,
}: {
  src: string
  poster?: string | null
  captions: PlayerCaption[]
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video || !src) return
    setError(null)
    let disposed = false
    let hls: Hls | null = null

    const attach = async (): Promise<void> => {
      const mod = await import('hls.js')
      if (disposed) return
      const HlsCtor = mod.default
      if (HlsCtor.isSupported()) {
        hls = new HlsCtor({ enableWorker: true })
        hls.on(HlsCtor.Events.ERROR, (_event, data) => {
          if (!data.fatal) return
          setError(
            data.response?.code
              ? `Playback failed (HTTP ${data.response.code}). Reopen the lesson to refresh the signed URLs.`
              : `Playback error: ${data.type}`,
          )
          hls?.destroy()
          hls = null
        })
        hls.loadSource(src)
        hls.attachMedia(video)
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = src
      } else {
        setError('HLS playback is not supported in this browser.')
      }
    }
    void attach()

    return () => {
      disposed = true
      hls?.destroy()
      video.removeAttribute('src')
      video.load()
    }
  }, [src])

  return (
    <div className="video-player">
      {error ? (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      ) : null}
      <video
        ref={videoRef}
        className="video-player__video"
        controls
        playsInline
        preload="metadata"
        poster={poster ?? undefined}
        crossOrigin="anonymous"
      >
        {captions.map((caption, index) => (
          <track
            key={caption.language}
            kind="captions"
            src={caption.src}
            srcLang={caption.language}
            label={caption.label}
            default={index === 0}
          />
        ))}
      </video>
    </div>
  )
}
