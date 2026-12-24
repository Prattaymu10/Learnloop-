import { useCallback, useEffect, useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../../components/auth-provider'
import { ErrorBanner, LoadingScreen, Pill, formatDate } from '../../../components/feedback'
import { Protected } from '../../../components/protected'
import { VideoPlayer, type PlayerCaption } from '../../../components/video-player'
import { errorMessage } from '../../../lib/api'
import type {
  PlaybackSession,
  VideoLesson,
  VideoLessonProgress,
} from '../../../lib/types'
import {
  formatDuration,
  lessonStatusTone,
  playbackUrl,
} from '../../../lib/video'

export const Route = createFileRoute('/app/lessons/$lessonId')({ component: LessonPlayerPage })

function LessonPlayerPage() {
  return (
    <Protected>
      <LessonPlayerWorkspace />
    </Protected>
  )
}

function LessonPlayerWorkspace() {
  const { lessonId } = Route.useParams()
  const { me, api, token } = useAuth()
  const institutionId = me?.claims.institutionId ?? null

  const [lesson, setLesson] = useState<VideoLesson | null>(null)
  const [progress, setProgress] = useState<VideoLessonProgress | null>(null)
  const [playback, setPlayback] = useState<PlaybackSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [playbackError, setPlaybackError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const [detail, prog] = await Promise.all([
        api<{ lesson: VideoLesson }>(`/lessons/${lessonId}`),
        api<VideoLessonProgress>(`/lessons/${lessonId}/progress`),
      ])
      setLesson(detail.lesson)
      setProgress(prog)
    } catch (err) {
      setError(errorMessage(err))
      setLesson(null)
    } finally {
      setLoading(false)
    }
  }, [api, lessonId])

  useEffect(() => {
    setLoading(true)
    setPlayback(null)
    void load()
  }, [load])

  // Live pipeline progress: poll until the lesson reaches a terminal state.
  useEffect(() => {
    const status = progress?.status ?? lesson?.status ?? null
    if (!loading && status && ['ready', 'failed', 'infected'].includes(status)) return
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const next = await api<VideoLessonProgress>(`/lessons/${lessonId}/progress`)
        if (cancelled) return
        setProgress(next)
        setLesson((prev) =>
          prev
            ? {
                ...prev,
                status: next.status,
                processingStage: next.stage,
                processingPercent: next.percent,
                errorCode: next.errorCode,
                errorMessage: next.errorMessage,
                durationSeconds: next.durationSeconds ?? prev.durationSeconds,
              }
            : prev,
        )
        if (next.status === 'ready') await load()
      } catch {
        // Transient polling errors are ignored; the next tick retries.
      }
    }, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [api, lessonId, load, loading, lesson?.status, progress?.status])

  // Issue a fresh signed playback session once the lesson is playable/ready.
  useEffect(() => {
    const status = lesson?.status
    if (!token || !status) return
    if (status !== 'playable' && status !== 'ready') {
      setPlayback(null)
      return
    }
    let cancelled = false
    setPlaybackError(null)
    api<PlaybackSession>(`/lessons/${lessonId}/playback`)
      .then((session) => {
        if (!cancelled) setPlayback(session)
      })
      .catch((err) => {
        if (!cancelled) {
          setPlayback(null)
          setPlaybackError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [api, lesson?.status, lessonId, token])

  if (!institutionId) {
    return (
      <div className="page">
        <div className="panel">
          <p className="muted">Select an institution first.</p>
          <Link className="button button--secondary" to="/app">
            Back to dashboard
          </Link>
        </div>
      </div>
    )
  }

  if (loading && !lesson && !progress) {
    return (
      <div className="page">
        <LoadingScreen label="Loading lesson..." />
      </div>
    )
  }

  const status = progress?.status ?? lesson?.status ?? 'uploading'
  const stage = progress?.stage ?? lesson?.processingStage ?? 'queued'
  const percent = progress?.percent ?? lesson?.processingPercent ?? 0
  const errorMessageText = progress?.errorMessage ?? lesson?.errorMessage ?? null
  const captions: PlayerCaption[] =
    playback?.playback.captions.map((caption) => ({
      language: caption.language,
      label: caption.label,
      src: playbackUrl(caption.path),
    })) ?? []

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="crumb">
            <Link to="/app/courses">Courses &amp; materials</Link>
            {lesson?.sectionId ? (
              <>
                {' / '}
                <Link to="/app/sections/$sectionId" params={{ sectionId: lesson.sectionId }}>
                  {lesson.sectionName ?? 'Section'}
                </Link>
              </>
            ) : null}
            {lesson ? ` / ${lesson.title}` : ''}
          </p>
          <h1>{lesson ? lesson.title : 'Video lesson'}</h1>
          {lesson?.description ? <p className="section-note">{lesson.description}</p> : null}
        </div>
        <div className="button-row">
          {lesson?.sectionId ? (
            <Link
              className="button button--secondary button--small"
              to="/app/sections/$sectionId"
              params={{ sectionId: lesson.sectionId }}
            >
              Back to section
            </Link>
          ) : null}
          <button
            className="button button--secondary button--small"
            type="button"
            onClick={() => void load()}
          >
            Refresh
          </button>
        </div>
      </div>

      <ErrorBanner message={error} />

      {!lesson ? (
        <div className="panel">
          <p className="muted">This lesson is not visible to your account, or it does not exist.</p>
          <Link className="button button--secondary" to="/app/courses">
            Back to courses
          </Link>
        </div>
      ) : (
        <>
          <section className="panel" aria-labelledby="lesson-player-heading">
            <div className="panel__heading">
              <h2 id="lesson-player-heading">Player</h2>
              <Pill tone={lessonStatusTone(status)}>{status}</Pill>
            </div>

            {playback && (status === 'playable' || status === 'ready') ? (
              <VideoPlayer
                src={playbackUrl(playback.playback.masterPath)}
                poster={playbackUrl(playback.playback.posterPath)}
                captions={captions}
              />
            ) : status === 'failed' || status === 'infected' ? (
              <div className="alert alert--error" role="alert">
                Processing stopped{lesson.errorCode ? ` (${lesson.errorCode})` : ''}:{' '}
                {errorMessageText ?? 'The lesson could not be processed.'}
                {me?.claims.scopes['content:upload'] ? (
                  <>
                    {' '}
                    <Link to="/app/video-issues">Open Processing issues</Link> to retry or discard it.
                  </>
                ) : null}
              </div>
            ) : status === 'playable' || status === 'ready' ? (
              <LoadingScreen label="Preparing signed playback session..." />
            ) : (
              <div className="upload-progress" aria-live="polite">
                <div className="upload-progress__meta">
                  <span>
                    Processing - {stage}
                    {stage === 'transcoding' && progress?.chunks
                      ? ` (${progress.chunks.ready ?? 0} chunks ready)`
                      : ''}
                  </span>
                  <strong>{percent}%</strong>
                </div>
                <div
                  className="progress"
                  role="progressbar"
                  aria-label="Processing progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <div className="progress__bar" style={{ width: `${percent}%` }} />
                </div>
                <p className="form-hint">
                  The lesson becomes playable as soon as the 360p rendition is ready, while the
                  remaining renditions, thumbnail, preview sprite and captions finish in the
                  background.
                </p>
              </div>
            )}

            <ErrorBanner message={playbackError} />

            {playback && status === 'ready' ? (
              <p className="quota-strip">
                Playable since {formatDate(playback.lesson.playableAt ?? null)} - fully ready{' '}
                {formatDate(playback.lesson.readyAt ?? null)}.
              </p>
            ) : null}
          </section>

          <div className="grid grid--two">
            <section className="panel" aria-labelledby="lesson-progress-heading">
              <div className="panel__heading">
                <h2 id="lesson-progress-heading">Processing status</h2>
                <span className="muted">{stage}</span>
              </div>
              <dl className="info-list">
                <div className="info-row">
                  <dt>State</dt>
                  <dd>
                    <Pill tone={lessonStatusTone(status)}>{status}</Pill>
                  </dd>
                </div>
                <div className="info-row">
                  <dt>Duration</dt>
                  <dd>{formatDuration(progress?.durationSeconds ?? lesson.durationSeconds)}</dd>
                </div>
                <div className="info-row">
                  <dt>Progress</dt>
                  <dd>{percent}%</dd>
                </div>
                {progress?.chunks ? (
                  <div className="info-row">
                    <dt>Chunks</dt>
                    <dd>
                      {progress.chunks.ready ?? 0} ready / {progress.chunks.processing ?? 0} encoding /{' '}
                      {progress.chunks.pending ?? 0} pending
                      {progress.chunks.failed ? ` / ${progress.chunks.failed} failed` : ''}
                    </dd>
                  </div>
                ) : null}
              </dl>

              {progress && progress.renditions.length > 0 ? (
                <ul className="stack-list stack-list--compact video-meta-list">
                  {progress.renditions.map((rendition) => (
                    <li key={rendition.name} className="stack-list__item">
                      <div>
                        <strong>{rendition.name}</strong>
                        <div className="muted small">
                          {rendition.width}x{rendition.height}
                          {rendition.errorMessage ? ` - ${rendition.errorMessage}` : ''}
                        </div>
                      </div>
                      <Pill
                        tone={
                          rendition.status === 'ready'
                            ? 'ok'
                            : rendition.status === 'failed'
                              ? 'danger'
                              : 'warn'
                        }
                      >
                        {rendition.status}
                      </Pill>
                    </li>
                  ))}
                </ul>
              ) : null}

              {progress && progress.events.length > 0 ? (
                <ol className="video-event-list" aria-label="Recent processing events">
                  {progress.events.slice(-8).reverse().map((event, index) => (
                    <li key={`${event.at}-${index}`}>
                      <span className="muted small">{formatDate(event.at)}</span>{' '}
                      <strong>{event.stage}</strong> - {event.percent}%
                    </li>
                  ))}
                </ol>
              ) : null}
            </section>

            <section className="panel" aria-labelledby="lesson-artifacts-heading">
              <div className="panel__heading">
                <h2 id="lesson-artifacts-heading">Captions &amp; renditions</h2>
                <span className="muted">
                  {playback?.playback.renditions.length ?? 0} renditions
                </span>
              </div>
              {progress && progress.transcripts.length > 0 ? (
                <ul className="stack-list stack-list--compact">
                  {progress.transcripts.map((transcript) => (
                    <li key={transcript.language} className="stack-list__item">
                      <div>
                        <strong>{transcript.language.toUpperCase()} captions</strong>
                        <div className="muted small">
                          {transcript.provider ?? 'whisper'}
                          {transcript.errorMessage ? ` - ${transcript.errorMessage}` : ''}
                        </div>
                      </div>
                      <Pill
                        tone={
                          transcript.status === 'ready'
                            ? 'ok'
                            : transcript.status === 'failed'
                              ? 'danger'
                              : 'warn'
                        }
                      >
                        {transcript.status}
                      </Pill>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Captions are generated after the source audio is extracted.</p>
              )}
              {playback && playback.playback.renditions.length > 0 ? (
                <ul className="stack-list stack-list--compact video-meta-list">
                  {playback.playback.renditions.map((rendition) => (
                    <li key={rendition.name} className="stack-list__item">
                      <div>
                        <strong>{rendition.name}</strong>
                        <div className="muted small">
                          {rendition.width}x{rendition.height} -{' '}
                          {Math.round(rendition.bandwidth / 1000)} kbps
                        </div>
                      </div>
                      <Pill tone="accent">{rendition.name}</Pill>
                    </li>
                  ))}
                </ul>
              ) : null}
              {playback?.playback.spriteMeta ? (
                <p className="form-hint">
                  Seek preview sprite: {playback.playback.spriteMeta.frameCount} frames (
                  {playback.playback.spriteMeta.columns}x{playback.playback.spriteMeta.rows}) every{' '}
                  {playback.playback.spriteMeta.intervalSeconds.toFixed(1)}s.
                </p>
              ) : null}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
