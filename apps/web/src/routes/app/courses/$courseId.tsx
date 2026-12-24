import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../../components/auth-provider'
import { ErrorBanner, InfoRow, LoadingScreen, Pill, SuccessBanner } from '../../../components/feedback'
import { Protected } from '../../../components/protected'
import { errorMessage } from '../../../lib/api'
import type {
  AcademicSession,
  Course,
  CurrentInstitutionResponse,
  SectionSummary,
} from '../../../lib/types'

export const Route = createFileRoute('/app/courses/$courseId')({ component: CoursePage })

function CoursePage() {
  return (
    <Protected>
      <CourseDetail />
    </Protected>
  )
}

function CourseDetail() {
  const { courseId } = Route.useParams()
  const { me, api } = useAuth()
  const navigate = useNavigate()
  const institutionId = me?.claims.institutionId ?? null
  const canManage = me?.claims.scopes['course:manage'] === 'all'

  const [course, setCourse] = useState<Course | null>(null)
  const [sections, setSections] = useState<SectionSummary[]>([])
  const [sessions, setSessions] = useState<AcademicSession[]>([])
  const [branches, setBranches] = useState<CurrentInstitutionResponse['branches']>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const [editCode, setEditCode] = useState('')
  const [editTitle, setEditTitle] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [sectionName, setSectionName] = useState('')
  const [sectionSessionId, setSectionSessionId] = useState('')
  const [sectionBranchId, setSectionBranchId] = useState('')
  const [sectionCapacity, setSectionCapacity] = useState('')

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const [courseData, sectionData, sessionData] = await Promise.all([
        api<{ courses: Course[] }>('/courses'),
        api<{ sections: SectionSummary[] }>('/sections'),
        api<{ sessions: AcademicSession[] }>('/academic/sessions'),
      ])
      const found = (courseData.courses ?? []).find((item) => item.id === courseId) ?? null
      setCourse(found)
      if (found) {
        setEditCode(found.code)
        setEditTitle(found.title)
        setEditDescription(found.description ?? '')
      }
      setSections((sectionData.sections ?? []).filter((item) => item.courseId === courseId))
      const sessionList = sessionData.sessions ?? []
      setSessions(sessionList)
      setSectionSessionId((current) => {
        if (current) return current
        return sessionList.find((item) => item.isActive)?.id ?? sessionList[0]?.id ?? ''
      })
      try {
        const institution = await api<CurrentInstitutionResponse>('/institutions/current')
        setBranches(institution.branches ?? [])
      } catch {
        setBranches([])
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [api, courseId, institutionId])

  useEffect(() => {
    void load()
  }, [load])

  const activeSession = useMemo(
    () => sessions.find((session) => session.isActive) ?? null,
    [sessions],
  )

  async function saveCourse(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy('save')
    setError(null)
    setNotice(null)
    try {
      const updated = await api<Course>(`/courses/${courseId}`, {
        method: 'PATCH',
        body: {
          code: editCode.trim(),
          title: editTitle.trim(),
          description: editDescription.trim() ? editDescription.trim() : null,
        },
      })
      setCourse(updated)
      setNotice('Course updated.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function deleteCourse(): Promise<void> {
    if (!course) return
    if (!window.confirm(`Delete ${course.code} - ${course.title}? Its sections and materials must be removed first.`)) {
      return
    }
    setBusy('delete')
    setError(null)
    setNotice(null)
    try {
      await api(`/courses/${courseId}`, { method: 'DELETE' })
      await navigate({ to: '/app/courses' })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function createSection(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy('section')
    setError(null)
    setNotice(null)
    try {
      const capacity = sectionCapacity.trim() ? Number(sectionCapacity) : undefined
      const created = await api<{ id: string; name: string }>('/sections', {
        method: 'POST',
        body: {
          courseId,
          name: sectionName.trim(),
          ...(sectionSessionId ? { academicSessionId: sectionSessionId } : {}),
          ...(sectionBranchId ? { branchId: sectionBranchId } : {}),
          ...(capacity ? { capacity } : {}),
        },
      })
      setSectionName('')
      setSectionCapacity('')
      setNotice(`Section ${created.name} created.`)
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
        <div className="panel">
          <p className="muted">Select an institution first.</p>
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
            <Link to="/app/courses">Courses &amp; materials</Link> / {course ? course.code : 'Course'}
          </p>
          <h1>{course ? course.title : loading ? 'Loading course...' : 'Course not found'}</h1>
          {course ? <p className="section-note">{course.code}</p> : null}
        </div>
        <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {loading ? (
        <LoadingScreen label="Loading course..." />
      ) : !course ? (
        <div className="panel">
          <p className="muted">This course does not exist in your active institution.</p>
          <Link className="button button--secondary" to="/app/courses">
            Back to courses
          </Link>
        </div>
      ) : (
        <>
          <div className="grid grid--two">
            <section className="panel" aria-labelledby="course-details-heading">
              <div className="panel__heading">
                <h2 id="course-details-heading">Course details</h2>
                <Pill tone="accent">{course.code}</Pill>
              </div>
              <dl className="info-list">
                <InfoRow label="Title">{course.title}</InfoRow>
                <InfoRow label="Code">{course.code}</InfoRow>
                <InfoRow label="Description">{course.description ?? 'No description'}</InfoRow>
                <InfoRow label="Sections">{sections.length}</InfoRow>
                <InfoRow label="Active session">
                  {activeSession ? activeSession.name : 'No active session'}
                </InfoRow>
              </dl>
              {canManage ? (
                <>
                  <form className="form form--spaced" onSubmit={(event) => void saveCourse(event)}>
                    <label className="field">
                      <span>Code</span>
                      <input
                        required
                        pattern="[A-Za-z0-9_-]+"
                        maxLength={32}
                        value={editCode}
                        onChange={(event) => setEditCode(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span>Title</span>
                      <input
                        required
                        maxLength={160}
                        value={editTitle}
                        onChange={(event) => setEditTitle(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span>Description</span>
                      <textarea
                        rows={2}
                        maxLength={2000}
                        value={editDescription}
                        onChange={(event) => setEditDescription(event.target.value)}
                      />
                    </label>
                    <div className="form-actions">
                      <button className="button button--primary" type="submit" disabled={busy === 'save'}>
                        {busy === 'save' ? 'Saving...' : 'Save course'}
                      </button>
                      <button
                        className="button button--danger"
                        type="button"
                        disabled={busy === 'delete'}
                        onClick={() => void deleteCourse()}
                      >
                        {busy === 'delete' ? 'Deleting...' : 'Delete course'}
                      </button>
                    </div>
                  </form>
                </>
              ) : null}
            </section>

            <section className="panel" aria-labelledby="course-sections-heading">
              <div className="panel__heading">
                <h2 id="course-sections-heading">Sections</h2>
                <span className="muted">{sections.length}</span>
              </div>
              {sections.length === 0 ? (
                <p className="muted">
                  No sections visible for this course. Create one below or ask an institution
                  manager to assign you to a section.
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
                          {section.name}
                        </Link>
                        <div className="muted small">
                          {section.academicSessionName}
                          {section.branchName ? ` - ${section.branchName}` : ''}
                          {section.capacity ? ` - capacity ${section.capacity}` : ''}
                        </div>
                      </div>
                      <Link
                        className="button button--secondary button--small"
                        to="/app/sections/$sectionId"
                        params={{ sectionId: section.id }}
                      >
                        Open
                      </Link>
                    </li>
                  ))}
                </ul>
              )}

              {canManage ? (
                <form className="form form--spaced" onSubmit={(event) => void createSection(event)}>
                  <h3 className="form-subheading">New section</h3>
                  <label className="field">
                    <span>Section name</span>
                    <input
                      required
                      maxLength={120}
                      value={sectionName}
                      onChange={(event) => setSectionName(event.target.value)}
                      placeholder="Batch A"
                    />
                  </label>
                  <div className="form-grid">
                    <label className="field">
                      <span>Academic session</span>
                      <select
                        value={sectionSessionId}
                        onChange={(event) => setSectionSessionId(event.target.value)}
                      >
                        <option value="">Use active session</option>
                        {sessions.map((session) => (
                          <option key={session.id} value={session.id}>
                            {session.name}
                            {session.isActive ? ' (active)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>Branch (optional)</span>
                      <select
                        value={sectionBranchId}
                        onChange={(event) => setSectionBranchId(event.target.value)}
                      >
                        <option value="">No branch</option>
                        {branches.map((branch) => (
                          <option key={branch.id} value={branch.id}>
                            {branch.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>Capacity (optional)</span>
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        value={sectionCapacity}
                        onChange={(event) => setSectionCapacity(event.target.value)}
                        placeholder="30"
                      />
                    </label>
                  </div>
                  <div className="form-actions">
                    <button className="button button--primary" type="submit" disabled={busy === 'section'}>
                      {busy === 'section' ? 'Creating...' : 'Create section'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="form-hint">
                  Creating sections requires institution-wide <code>course:manage</code> access.
                </p>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
