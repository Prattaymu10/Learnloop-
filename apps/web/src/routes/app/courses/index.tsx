import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../../components/auth-provider'
import { ErrorBanner, LoadingScreen, Pill, SuccessBanner, formatDate } from '../../../components/feedback'
import { Protected } from '../../../components/protected'
import { errorMessage } from '../../../lib/api'
import { formatBytes } from '../../../lib/materials'
import type {
  AcademicSession,
  Course,
  SectionSummary,
  StorageQuota,
} from '../../../lib/types'

export const Route = createFileRoute('/app/courses/')({ component: CoursesPage })

function CoursesPage() {
  return (
    <Protected>
      <Courses />
    </Protected>
  )
}

function Courses() {
  const { me, api } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const scopes = me?.claims.scopes ?? {}
  const canManageInstitution = scopes['course:manage'] === 'all'
  const canUpload = Boolean(scopes['content:upload'])

  const [courses, setCourses] = useState<Course[]>([])
  const [sessions, setSessions] = useState<AcademicSession[]>([])
  const [sections, setSections] = useState<SectionSummary[]>([])
  const [quota, setQuota] = useState<StorageQuota | null>(null)
  const [loading, setLoading] = useState(Boolean(institutionId))
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [courseCode, setCourseCode] = useState('')
  const [courseTitle, setCourseTitle] = useState('')
  const [courseDescription, setCourseDescription] = useState('')
  const [sessionName, setSessionName] = useState('')
  const [sessionStarts, setSessionStarts] = useState('')
  const [sessionEnds, setSessionEnds] = useState('')
  const [sessionActive, setSessionActive] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const [courseData, sessionData, sectionData] = await Promise.all([
        api<{ courses: Course[] }>('/courses'),
        api<{ sessions: AcademicSession[] }>('/academic/sessions'),
        api<{ sections: SectionSummary[] }>('/sections'),
      ])
      setCourses(courseData.courses ?? [])
      setSessions(sessionData.sessions ?? [])
      setSections(sectionData.sections ?? [])
      try {
        setQuota(await api<StorageQuota>('/storage/quota'))
      } catch {
        setQuota(null)
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [api, institutionId])

  useEffect(() => {
    void load()
  }, [load])

  async function createCourse(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy('course')
    setError(null)
    setNotice(null)
    try {
      const course = await api<Course>('/courses', {
        method: 'POST',
        body: {
          code: courseCode.trim(),
          title: courseTitle.trim(),
          ...(courseDescription.trim() ? { description: courseDescription.trim() } : {}),
        },
      })
      setCourseCode('')
      setCourseTitle('')
      setCourseDescription('')
      setNotice(`Course ${course.code} created.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function createSession(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy('session')
    setError(null)
    setNotice(null)
    try {
      const session = await api<AcademicSession>('/academic/sessions', {
        method: 'POST',
        body: {
          name: sessionName.trim(),
          startsOn: sessionStarts,
          endsOn: sessionEnds,
          isActive: sessionActive,
        },
      })
      setSessionName('')
      setSessionStarts('')
      setSessionEnds('')
      setNotice(`Academic session "${session.name}" created.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function activateSession(session: AcademicSession): Promise<void> {
    setBusy(`activate-${session.id}`)
    setError(null)
    setNotice(null)
    try {
      await api(`/academic/sessions/${session.id}`, {
        method: 'PATCH',
        body: { isActive: true },
      })
      setNotice(`${session.name} is now the active academic session.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  if (!institutionId) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Courses &amp; materials</p>
            <h1>No active institution</h1>
          </div>
        </div>
        <div className="panel">
          <p className="muted">Select or create an institution from the dashboard first.</p>
          <Link className="button button--secondary" to="/app">
            Back to dashboard
          </Link>
        </div>
      </div>
    )
  }

  const quotaTotal = quota?.quotaBytes ?? 0
  const quotaCommitted = quota ? quota.usedBytes + quota.reservedBytes : 0
  const quotaPercent = quotaTotal > 0 ? Math.min(100, Math.round((quotaCommitted / quotaTotal) * 100)) : 0

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Courses &amp; materials</p>
          <h1>Learning workspace</h1>
          <p className="section-note">
            Courses, sections, academic sessions and the secure lesson-material library.
          </p>
        </div>
        <div className="button-row">
          {canUpload ? (
            <Link className="button button--secondary button--small" to="/app/library">
              My uploads
            </Link>
          ) : null}
          <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {loading ? (
        <LoadingScreen label="Loading courses and sections..." />
      ) : (
        <>
          <div className="grid grid--two">
            <section className="panel" aria-labelledby="courses-heading">
              <div className="panel__heading">
                <h2 id="courses-heading">Courses</h2>
                <span className="muted">{courses.length} course{courses.length === 1 ? '' : 's'}</span>
              </div>
              {courses.length === 0 ? (
                <p className="muted">No courses yet.</p>
              ) : (
                <ul className="stack-list">
                  {courses.map((course) => (
                    <li key={course.id} className="stack-list__item">
                      <div>
                        <Link
                          className="item-link"
                          to="/app/courses/$courseId"
                          params={{ courseId: course.id }}
                        >
                          {course.title}
                        </Link>
                        <div className="muted small">
                          {course.code}
                          {course.description ? ` - ${course.description}` : ''}
                        </div>
                      </div>
                      <Pill tone="accent">{course.code}</Pill>
                    </li>
                  ))}
                </ul>
              )}
              {canManageInstitution ? (
                <form className="form form--inline form--spaced" onSubmit={(event) => void createCourse(event)}>
                  <label className="field">
                    <span>Code</span>
                    <input
                      required
                      pattern="[A-Za-z0-9_-]+"
                      maxLength={32}
                      value={courseCode}
                      onChange={(event) => setCourseCode(event.target.value)}
                      placeholder="PHY-101"
                    />
                  </label>
                  <label className="field">
                    <span>Title</span>
                    <input
                      required
                      maxLength={160}
                      value={courseTitle}
                      onChange={(event) => setCourseTitle(event.target.value)}
                      placeholder="Physics"
                    />
                  </label>
                  <label className="field">
                    <span>Description</span>
                    <input
                      maxLength={2000}
                      value={courseDescription}
                      onChange={(event) => setCourseDescription(event.target.value)}
                      placeholder="Mechanics and waves"
                    />
                  </label>
                  <button className="button button--primary" type="submit" disabled={busy === 'course'}>
                    {busy === 'course' ? 'Creating...' : 'Create course'}
                  </button>
                </form>
              ) : (
                <p className="form-hint">
                  Only institution-wide managers (<code>course:manage = all</code>) can create courses
                  and sections.
                </p>
              )}
            </section>

            <section className="panel" aria-labelledby="sessions-heading">
              <div className="panel__heading">
                <h2 id="sessions-heading">Academic sessions</h2>
                <span className="muted">{sessions.length}</span>
              </div>
              {sessions.length === 0 ? (
                <p className="muted">No academic sessions yet.</p>
              ) : (
                <ul className="stack-list">
                  {sessions.map((session) => (
                    <li key={session.id} className="stack-list__item">
                      <div>
                        <strong>{session.name}</strong>
                        <div className="muted small">
                          {session.startsOn} to {session.endsOn}
                        </div>
                      </div>
                      <div className="button-row">
                        {session.isActive ? (
                          <Pill tone="ok">Active</Pill>
                        ) : canManageInstitution ? (
                          <button
                            className="button button--secondary button--small"
                            type="button"
                            disabled={busy === `activate-${session.id}`}
                            onClick={() => void activateSession(session)}
                          >
                            {busy === `activate-${session.id}` ? 'Activating...' : 'Activate'}
                          </button>
                        ) : (
                          <Pill>Inactive</Pill>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {canManageInstitution ? (
                <form className="form form--inline form--spaced" onSubmit={(event) => void createSession(event)}>
                  <label className="field">
                    <span>Session name</span>
                    <input
                      required
                      maxLength={120}
                      value={sessionName}
                      onChange={(event) => setSessionName(event.target.value)}
                      placeholder="2026"
                    />
                  </label>
                  <label className="field">
                    <span>Starts on</span>
                    <input
                      required
                      type="date"
                      value={sessionStarts}
                      onChange={(event) => setSessionStarts(event.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span>Ends on</span>
                    <input
                      required
                      type="date"
                      value={sessionEnds}
                      onChange={(event) => setSessionEnds(event.target.value)}
                    />
                  </label>
                  <label className="checkbox checkbox--inline">
                    <input
                      type="checkbox"
                      checked={sessionActive}
                      onChange={(event) => setSessionActive(event.target.checked)}
                    />
                    <span>Set active</span>
                  </label>
                  <button className="button button--primary" type="submit" disabled={busy === 'session'}>
                    {busy === 'session' ? 'Creating...' : 'Add session'}
                  </button>
                </form>
              ) : null}
            </section>
          </div>

          <section className="panel" aria-labelledby="sections-heading">
            <div className="panel__heading">
              <h2 id="sections-heading">Your sections</h2>
              <span className="muted">
                {sections.length} visible section{sections.length === 1 ? '' : 's'}
              </span>
            </div>
            {sections.length === 0 ? (
              <p className="muted">
                No sections are visible to your account yet. Institution managers create sections and
                assign teachers or enroll students from a course page or section page.
              </p>
            ) : (
              <ul className="stack-list">
                {sections.map((section) => (
                  <li key={section.id} className="stack-list__item">
                    <div>
                      <Link
                        className="item-link"
                        to="/app/sections/$sectionId"
                        params={{ sectionId: section.id }}
                      >
                        {section.courseCode} - {section.name}
                      </Link>
                      <div className="muted small">
                        {section.courseTitle} - {section.academicSessionName}
                        {section.branchName ? ` - ${section.branchName}` : ''}
                        {section.capacity ? ` - capacity ${section.capacity}` : ''}
                      </div>
                    </div>
                    <Link
                      className="button button--secondary button--small"
                      to="/app/sections/$sectionId"
                      params={{ sectionId: section.id }}
                    >
                      Open section
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {quota ? (
            <section className="panel" aria-labelledby="quota-heading">
              <div className="panel__heading">
                <h2 id="quota-heading">Storage quota</h2>
                <span className="muted">{quotaPercent}% committed</span>
              </div>
              <div className="grid grid--three">
                <div className="stat">
                  <span className="stat__label">Used</span>
                  <strong>{formatBytes(quota.usedBytes)}</strong>
                </div>
                <div className="stat">
                  <span className="stat__label">Reserved (active uploads)</span>
                  <strong>{formatBytes(quota.reservedBytes)}</strong>
                </div>
                <div className="stat">
                  <span className="stat__label">Available</span>
                  <strong>{formatBytes(quota.availableBytes)}</strong>
                </div>
              </div>
              <div
                className="progress"
                role="progressbar"
                aria-label="Storage quota used"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={quotaPercent}
              >
                <div className="progress__bar" style={{ width: `${quotaPercent}%` }} />
              </div>
              <p className="form-hint">
                Quota {formatBytes(quota.quotaBytes)}. Uploads reserve space atomically when they
                start; abandoned sessions expire after 24 hours. Last refreshed {formatDate(new Date().toISOString())}.
              </p>
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}
