import { useCallback, useEffect, useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import {
  ErrorBanner,
  LoadingScreen,
  Pill,
  SuccessBanner,
  formatDate,
} from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import { formatBytes } from '../../lib/materials'
import type { ProcessingIssue } from '../../lib/types'
import { formatDuration, lessonStatusTone } from '../../lib/video'

export const Route = createFileRoute('/app/video-issues')({ component: VideoIssuesPage })

function VideoIssuesPage() {
  return (
    <Protected>
      <VideoIssuesWorkspace />
    </Protected>
  )
}

function VideoIssuesWorkspace() {
  const { me, api } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const canManage = Boolean(me?.claims.scopes['content:upload'])

  const [issues, setIssues] = useState<ProcessingIssue[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!canManage) {
      setLoading(false)
      return
    }
    setError(null)
    try {
      const result = await api<{ issues: ProcessingIssue[] }>('/admin/video/issues')
      setIssues(result.issues ?? [])
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [api, canManage])

  useEffect(() => {
    void load()
  }, [load])

  async function retry(issue: ProcessingIssue): Promise<void> {
    setBusyId(issue.id)
    setError(null)
    setNotice(null)
    try {
      await api(`/admin/video/issues/${issue.id}/retry`, { method: 'POST' })
      setNotice(
        `Retry queued for "${issue.title}". Already-committed chunks are kept; only unfinished work is redone.`,
      )
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function discard(issue: ProcessingIssue): Promise<void> {
    if (
      !window.confirm(
        `Discard "${issue.title}"? Queued jobs are cancelled, produced HLS artifacts are removed and the lesson is hidden from students.`,
      )
    ) {
      return
    }
    setBusyId(issue.id)
    setError(null)
    setNotice(null)
    try {
      await api(`/admin/video/issues/${issue.id}/discard`, { method: 'POST' })
      setNotice(`"${issue.title}" discarded.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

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

  if (!canManage) {
    return (
      <div className="page">
        <div className="panel">
          <p className="muted">
            The processing issues page requires the <code>content:upload</code> permission.
          </p>
          <Link className="button button--secondary" to="/app">
            Back to dashboard
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="crumb">
            <Link to="/app/courses">Courses &amp; materials</Link> / Processing issues
          </p>
          <h1>Processing issues</h1>
          <p className="section-note">
            Failed lessons, chunks, renditions and caption jobs. Retry is idempotent and keeps
            completed chunks; discard cancels jobs and removes artifacts.
          </p>
        </div>
        <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {loading ? (
        <LoadingScreen label="Loading processing issues..." />
      ) : issues.length === 0 ? (
        <div className="panel">
          <p className="muted">No video processing issues. Every pipeline finished cleanly.</p>
        </div>
      ) : (
        <div className="stack-list">
          {issues.map((issue) => (
            <section key={issue.id} className="panel issue-card" aria-labelledby={`issue-${issue.id}`}>
              <div className="panel__heading">
                <h2 id={`issue-${issue.id}`}>
                  <Link
                    className="item-link"
                    to="/app/lessons/$lessonId"
                    params={{ lessonId: issue.id }}
                  >
                    {issue.title}
                  </Link>
                </h2>
                <Pill tone={lessonStatusTone(issue.status)}>{issue.status}</Pill>
              </div>
              <div className="grid grid--two">
                <dl className="info-list">
                  <div className="info-row">
                    <dt>Source</dt>
                    <dd>
                      {issue.originalFilename} - {formatBytes(issue.sizeBytes)}
                    </dd>
                  </div>
                  <div className="info-row">
                    <dt>Stage</dt>
                    <dd>
                      {issue.processingStage} ({issue.processingPercent}%)
                    </dd>
                  </div>
                  <div className="info-row">
                    <dt>Duration</dt>
                    <dd>{formatDuration(issue.durationSeconds)}</dd>
                  </div>
                  <div className="info-row">
                    <dt>Failed</dt>
                    <dd>{formatDate(issue.failedAt ?? issue.updatedAt)}</dd>
                  </div>
                </dl>
                <dl className="info-list">
                  <div className="info-row">
                    <dt>Error</dt>
                    <dd>
                      {issue.errorCode ?? 'Unknown'}
                      {issue.errorMessage ? ` - ${issue.errorMessage}` : ''}
                    </dd>
                  </div>
                  <div className="info-row">
                    <dt>Chunks</dt>
                    <dd>
                      {issue.chunks.ready} / {issue.chunks.total} ready
                      {issue.chunks.failed ? `, ${issue.chunks.failed} failed` : ''}
                    </dd>
                  </div>
                  <div className="info-row">
                    <dt>Failed renditions</dt>
                    <dd>
                      {issue.failedRenditions.length > 0
                        ? issue.failedRenditions.join(', ')
                        : 'None'}
                    </dd>
                  </div>
                  <div className="info-row">
                    <dt>Transcript</dt>
                    <dd>
                      {issue.transcriptStatus ?? 'Not started'}
                      {issue.transcriptError ? ` - ${issue.transcriptError}` : ''}
                    </dd>
                  </div>
                </dl>
              </div>
              <div className="button-row">
                <button
                  className="button button--primary button--small"
                  type="button"
                  disabled={busyId === issue.id || !issue.retryable}
                  onClick={() => void retry(issue)}
                >
                  {busyId === issue.id ? 'Working...' : 'Retry'}
                </button>
                <button
                  className="button button--danger button--small"
                  type="button"
                  disabled={busyId === issue.id}
                  onClick={() => void discard(issue)}
                >
                  Discard
                </button>
                <Link
                  className="button button--secondary button--small"
                  to="/app/lessons/$lessonId"
                  params={{ lessonId: issue.id }}
                >
                  Open lesson
                </Link>
              </div>
              {!issue.retryable ? (
                <p className="form-hint">The source blob is missing; this lesson can only be discarded.</p>
              ) : null}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
