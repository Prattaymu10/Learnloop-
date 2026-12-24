import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../../components/auth-provider'
import {
  ErrorBanner,
  InfoRow,
  LoadingScreen,
  Pill,
  SuccessBanner,
  formatDate,
} from '../../../components/feedback'
import { Protected } from '../../../components/protected'
import { errorMessage, isApiError } from '../../../lib/api'
import {
  downloadMaterial,
  fileKindLabel,
  formatBytes,
  uploadLessonMaterial,
  type UploadProgress,
} from '../../../lib/materials'
import type {
  Material,
  SectionDetail,
  SectionEnrollment,
  SectionStaffMember,
  StorageQuota,
  VideoLesson,
  VideoLessonProgress,
} from '../../../lib/types'
import {
  formatDuration,
  isVideoUploadCancelled,
  lessonStatusTone,
  uploadVideoLesson,
  type VideoUploadProgress,
} from '../../../lib/video'

export const Route = createFileRoute('/app/sections/$sectionId')({ component: SectionPage })

function SectionPage() {
  return (
    <Protected>
      <SectionWorkspace />
    </Protected>
  )
}

function SectionWorkspace() {
  const { sectionId } = Route.useParams()
  const { me, api, token } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const scopes = me?.claims.scopes ?? {}
  const canUpload = Boolean(scopes['content:upload'])
  const hasManageScope = Boolean(scopes['course:manage'])

  const [section, setSection] = useState<SectionDetail | null>(null)
  const [materials, setMaterials] = useState<Material[]>([])
  const [videos, setVideos] = useState<VideoLesson[]>([])
  const [videoProgress, setVideoProgress] = useState<Record<string, VideoLessonProgress>>({})
  const [quota, setQuota] = useState<StorageQuota | null>(null)
  const [staff, setStaff] = useState<SectionStaffMember[]>([])
  const [enrollments, setEnrollments] = useState<SectionEnrollment[]>([])
  const [canManage, setCanManage] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [file, setFile] = useState<File | null>(null)
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadDescription, setUploadDescription] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [videoFile, setVideoFile] = useState<File | null>(null)
  const [videoTitle, setVideoTitle] = useState('')
  const [videoDescription, setVideoDescription] = useState('')
  const [videoUploading, setVideoUploading] = useState(false)
  const [videoUploadProgress, setVideoUploadProgress] = useState<VideoUploadProgress | null>(null)
  const [videoError, setVideoError] = useState<string | null>(null)
  const videoAbortRef = useRef<AbortController | null>(null)
  const videoInputRef = useRef<HTMLInputElement | null>(null)

  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const [staffEmail, setStaffEmail] = useState('')
  const [staffRole, setStaffRole] = useState<'teacher' | 'ta'>('teacher')
  const [enrollEmail, setEnrollEmail] = useState('')
  const [enrollRoll, setEnrollRoll] = useState('')
  const [manageBusy, setManageBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const [sectionData, materialData, videoData] = await Promise.all([
        api<{ section: SectionDetail }>(`/sections/${sectionId}`),
        api<{ materials: Material[] }>(`/materials?sectionId=${sectionId}`),
        api<{ lessons: VideoLesson[] }>(`/lessons?sectionId=${sectionId}`).catch(() => ({
          lessons: [] as VideoLesson[],
        })),
      ])
      setSection(sectionData.section)
      setMaterials(materialData.materials ?? [])
      setVideos(videoData.lessons ?? [])
      try {
        setQuota(await api<StorageQuota>('/storage/quota'))
      } catch {
        setQuota(null)
      }
      if (hasManageScope) {
        const results = await Promise.allSettled([
          api<{ staff: SectionStaffMember[] }>(`/sections/${sectionId}/staff`),
          api<{ enrollments: SectionEnrollment[] }>(`/sections/${sectionId}/enrollments`),
        ])
        const staffResult = results[0]
        const enrollResult = results[1]
        if (staffResult.status === 'fulfilled') setStaff(staffResult.value.staff ?? [])
        else setStaff([])
        if (enrollResult.status === 'fulfilled') setEnrollments(enrollResult.value.enrollments ?? [])
        else setEnrollments([])
        const allowed = staffResult.status === 'fulfilled' || enrollResult.status === 'fulfilled'
        setCanManage(allowed)
        if (!allowed) {
          const firstReason = results.find(
            (result): result is PromiseRejectedResult => result.status === 'rejected',
          )?.reason
          if (isApiError(firstReason) && firstReason.status === 403) {
            setCanManage(false)
          }
        }
      } else {
        setCanManage(false)
        setStaff([])
        setEnrollments([])
      }
    } catch (err) {
      setError(errorMessage(err))
      setSection(null)
    } finally {
      setLoading(false)
    }
  }, [api, hasManageScope, institutionId, sectionId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      videoAbortRef.current?.abort()
    }
  }, [])

  const activeVideoIds = videos
    .filter((lesson) => ['uploading', 'quarantined', 'processing', 'playable'].includes(lesson.status))
    .map((lesson) => lesson.id)
  const activeVideoKey = activeVideoIds.join(',')

  useEffect(() => {
    if (!activeVideoKey) return
    const ids = activeVideoKey.split(',')
    let cancelled = false
    const tick = async () => {
      const results = await Promise.allSettled(
        ids.map((id) => api<VideoLessonProgress>(`/lessons/${id}/progress`)),
      )
      if (cancelled) return
      const patch: Record<string, VideoLessonProgress> = {}
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') patch[ids[index]] = result.value
      })
      if (Object.keys(patch).length > 0) {
        setVideoProgress((previous) => ({ ...previous, ...patch }))
        const changed = Object.values(patch).some((entry) => entry.status === 'ready')
        if (changed) void load()
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [activeVideoKey, api, load])

  function handleFileChange(nextFile: File | null): void {
    setFile(nextFile)
    setUploadError(null)
    setUploadProgress(null)
    if (nextFile) {
      const withoutExtension = nextFile.name.replace(/\.[^.]+$/, '')
      setUploadTitle(withoutExtension || nextFile.name)
    }
  }

  async function handleUpload(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!file) {
      setUploadError('Choose a PDF, DOCX or PPTX file to upload.')
      return
    }
    if (!token) {
      setUploadError('Your session is not ready yet. Reload and try again.')
      return
    }
    setUploading(true)
    setUploadError(null)
    setNotice(null)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const outcome = await uploadLessonMaterial({
        token,
        sectionId,
        file,
        title: uploadTitle,
        description: uploadDescription,
        signal: controller.signal,
        onProgress: setUploadProgress,
      })
      if (outcome.material) {
        setNotice(`"${outcome.material.title}" was verified clean and published to this section.`)
        setFile(null)
        setUploadTitle('')
        setUploadDescription('')
        setUploadProgress(null)
        if (fileInputRef.current) fileInputRef.current.value = ''
        await load()
      } else if (outcome.upload.status === 'infected') {
        setUploadError(
          `Virus scan rejected "${outcome.upload.originalFilename}"${
            outcome.upload.scanNote ? `: ${outcome.upload.scanNote}` : '.'
          } The uploader has been notified immediately.`,
        )
        setUploadProgress(null)
      } else if (outcome.upload.status === 'rejected') {
        setUploadError(
          `Upload "${outcome.upload.originalFilename}" was rejected${
            outcome.upload.scanNote ? `: ${outcome.upload.scanNote}` : '.'
          }`,
        )
        setUploadProgress(null)
      } else {
        setUploadError(
          `The scan is still ${outcome.upload.status}. Refresh the page in a moment to check whether the upload became clean.`,
        )
      }
    } catch (err) {
      setUploadProgress(null)
      if (err instanceof Error && err.message.toLowerCase().includes('cancel')) {
        setUploadError('Upload cancelled. The quota reservation was released.')
      } else {
        setUploadError(errorMessage(err))
      }
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  function cancelUpload(): void {
    abortRef.current?.abort()
  }

  function handleVideoFileChange(nextFile: File | null): void {
    setVideoFile(nextFile)
    setVideoError(null)
    setVideoUploadProgress(null)
    if (nextFile) {
      const withoutExtension = nextFile.name.replace(/\.[^.]+$/, '')
      setVideoTitle(withoutExtension || nextFile.name)
    }
  }

  async function handleVideoUpload(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!videoFile) {
      setVideoError('Choose an MP4, MOV or MKV video to upload.')
      return
    }
    if (!token) {
      setVideoError('Your session is not ready yet. Reload and try again.')
      return
    }
    setVideoUploading(true)
    setVideoError(null)
    setNotice(null)
    const controller = new AbortController()
    videoAbortRef.current = controller
    try {
      const outcome = await uploadVideoLesson({
        token,
        sectionId,
        file: videoFile,
        title: videoTitle,
        description: videoDescription,
        signal: controller.signal,
        onProgress: setVideoUploadProgress,
      })
      if (outcome.upload.status === 'clean') {
        setNotice(
          `"${outcome.lesson.title}" uploaded and queued for processing. Live progress appears below; it becomes playable once the 360p rendition is ready.`,
        )
        setVideoFile(null)
        setVideoTitle('')
        setVideoDescription('')
        setVideoUploadProgress(null)
        if (videoInputRef.current) videoInputRef.current.value = ''
        await load()
      } else if (outcome.upload.status === 'infected') {
        setVideoError(
          `Virus scan rejected "${outcome.upload.originalFilename}"${
            outcome.upload.scanNote ? `: ${outcome.upload.scanNote}` : '.'
          }`,
        )
        setVideoUploadProgress(null)
        await load()
      } else if (outcome.upload.status === 'rejected') {
        setVideoError(
          `Upload "${outcome.upload.originalFilename}" was rejected${
            outcome.upload.scanNote ? `: ${outcome.upload.scanNote}` : '.'
          }`,
        )
        setVideoUploadProgress(null)
      } else {
        setVideoError(
          `The scan is still ${outcome.upload.status}. Refresh in a moment to check whether the upload became clean.`,
        )
      }
    } catch (err) {
      setVideoUploadProgress(null)
      if (isVideoUploadCancelled(err)) {
        setVideoError('Video upload cancelled. The quota reservation was released and the lesson was removed.')
      } else {
        setVideoError(errorMessage(err))
      }
    } finally {
      setVideoUploading(false)
      videoAbortRef.current = null
    }
  }

  function cancelVideoUpload(): void {
    videoAbortRef.current?.abort()
  }

  async function handleDownload(material: Material): Promise<void> {
    if (!token) return
    setDownloadingId(material.id)
    setError(null)
    try {
      await downloadMaterial(token, material)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setDownloadingId(null)
    }
  }

  async function handleDeleteMaterial(material: Material): Promise<void> {
    if (!window.confirm(`Delete "${material.title}" from this section? This is soft-deleted and garbage-collected after the grace period.`)) {
      return
    }
    setDeletingId(material.id)
    setError(null)
    setNotice(null)
    try {
      await api(`/materials/${material.id}`, { method: 'DELETE' })
      setNotice(`"${material.title}" deleted.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setDeletingId(null)
    }
  }

  async function addStaff(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setManageBusy('staff')
    setError(null)
    setNotice(null)
    try {
      const member = await api<SectionStaffMember>(`/sections/${sectionId}/staff`, {
        method: 'POST',
        body: { email: staffEmail.trim(), role: staffRole },
      })
      setStaffEmail('')
      setNotice(`${member.fullName} added as ${member.role}.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setManageBusy(null)
    }
  }

  async function removeStaff(member: SectionStaffMember): Promise<void> {
    setManageBusy(`staff-${member.id}`)
    setError(null)
    setNotice(null)
    try {
      await api(
        `/sections/${sectionId}/staff/${member.userId}?role=${encodeURIComponent(member.role)}`,
        { method: 'DELETE' },
      )
      setNotice(`${member.fullName} removed from ${member.role} staff.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setManageBusy(null)
    }
  }

  async function addEnrollment(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setManageBusy('enrollment')
    setError(null)
    setNotice(null)
    try {
      const enrollment = await api<SectionEnrollment>(`/sections/${sectionId}/enrollments`, {
        method: 'POST',
        body: {
          email: enrollEmail.trim(),
          ...(enrollRoll.trim() ? { rollNumber: enrollRoll.trim() } : {}),
        },
      })
      setEnrollEmail('')
      setEnrollRoll('')
      setNotice(`${enrollment.fullName} enrolled.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setManageBusy(null)
    }
  }

  async function removeEnrollment(enrollment: SectionEnrollment): Promise<void> {
    setManageBusy(`enrollment-${enrollment.id}`)
    setError(null)
    setNotice(null)
    try {
      await api(`/sections/${sectionId}/enrollments/${enrollment.studentUserId}`, {
        method: 'DELETE',
      })
      setNotice(`${enrollment.fullName} removed from the section.`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setManageBusy(null)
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
            <Link to="/app/courses">Courses &amp; materials</Link>
            {section ? (
              <>
                {' / '}
                <Link to="/app/courses/$courseId" params={{ courseId: section.courseId }}>
                  {section.courseCode}
                </Link>
              </>
            ) : null}
            {section ? ` / ${section.name}` : ''}
          </p>
          <h1>{section ? section.name : loading ? 'Loading section...' : 'Section unavailable'}</h1>
          {section ? (
            <p className="section-note">
              {section.courseTitle} - {section.academicSessionName}
              {section.branchName ? ` - ${section.branchName}` : ''}
            </p>
          ) : null}
        </div>
        <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {loading && !section ? (
        <LoadingScreen label="Loading section..." />
      ) : !section ? (
        <div className="panel">
          <p className="muted">
            This section is not visible to your account, or it does not exist.
          </p>
          <Link className="button button--secondary" to="/app/courses">
            Back to courses
          </Link>
        </div>
      ) : (
        <>
          <section className="panel" aria-labelledby="section-details-heading">
            <div className="panel__heading">
              <h2 id="section-details-heading">Section details</h2>
              <Pill tone="ok">{section.courseCode}</Pill>
            </div>
            <div className="grid grid--three">
              <dl className="info-list">
                <InfoRow label="Course">
                  <Link to="/app/courses/$courseId" params={{ courseId: section.courseId }}>
                    {section.courseTitle}
                  </Link>
                </InfoRow>
                <InfoRow label="Session">{section.academicSessionName}</InfoRow>
              </dl>
              <dl className="info-list">
                <InfoRow label="Branch">{section.branchName ?? 'No branch'}</InfoRow>
                <InfoRow label="Capacity">{section.capacity ?? 'Not set'}</InfoRow>
              </dl>
              <dl className="info-list">
                <InfoRow label="Materials">{materials.length}</InfoRow>
                <InfoRow label="Quota available">
                  {quota ? formatBytes(quota.availableBytes) : 'Not available'}
                </InfoRow>
              </dl>
            </div>
          </section>

          <section className="panel" aria-labelledby="materials-heading">
            <div className="panel__heading">
              <h2 id="materials-heading">Lesson materials</h2>
              <span className="muted">{materials.length} published</span>
            </div>

            {materials.length === 0 ? (
              <p className="muted">
                No lesson materials have been published to this section yet.
              </p>
            ) : (
              <ul className="stack-list">
                {materials.map((material) => (
                  <li key={material.id} className="stack-list__item material-item">
                    <div>
                      <div className="material-title-row">
                        <Link
                          className="item-link"
                          to="/app/materials/$materialId"
                          params={{ materialId: material.id }}
                        >
                          {material.title}
                        </Link>
                        <Pill tone="accent">
                          {fileKindLabel(material.mimeType, material.originalFilename)}
                        </Pill>
                      </div>
                      <div className="muted small">
                        {material.originalFilename} - {formatBytes(material.sizeBytes)} -{' '}
                        {formatDate(material.createdAt)}
                        {material.description ? ` - ${material.description}` : ''}
                      </div>
                    </div>
                    <div className="button-row">
                      <Link
                        className="button button--secondary button--small"
                        to="/app/materials/$materialId"
                        params={{ materialId: material.id }}
                      >
                        View
                      </Link>
                      <button
                        className="button button--secondary button--small"
                        type="button"
                        disabled={downloadingId === material.id}
                        onClick={() => void handleDownload(material)}
                      >
                        {downloadingId === material.id ? 'Downloading...' : 'Download'}
                      </button>
                      {canUpload ? (
                        <button
                          className="button button--danger button--small"
                          type="button"
                          disabled={deletingId === material.id}
                          onClick={() => void handleDeleteMaterial(material)}
                        >
                          {deletingId === material.id ? 'Deleting...' : 'Delete'}
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {canUpload ? (
              <form className="form form--spaced upload-form" onSubmit={(event) => void handleUpload(event)}>
                <h3 className="form-subheading">Upload lesson material</h3>
                <p className="form-hint">
                  PDF, DOCX or PPTX up to 4 GB. Files are sent in resumable 8 MB chunks, scanned for
                  malware in quarantine and published only when clean.
                </p>
                <div className="form-grid">
                  <label className="field">
                    <span>File</span>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,.docx,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation"
                      disabled={uploading}
                      onChange={(event) => handleFileChange(event.target.files?.[0] ?? null)}
                    />
                  </label>
                  <label className="field">
                    <span>Title</span>
                    <input
                      required
                      maxLength={200}
                      disabled={uploading}
                      value={uploadTitle}
                      onChange={(event) => setUploadTitle(event.target.value)}
                      placeholder="Chapter 1 notes"
                    />
                  </label>
                </div>
                <label className="field">
                  <span>Description (optional)</span>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    disabled={uploading}
                    value={uploadDescription}
                    onChange={(event) => setUploadDescription(event.target.value)}
                    placeholder="Short summary shown with the material"
                  />
                </label>
                {uploadProgress ? (
                  <div className="upload-progress" aria-live="polite">
                    <div className="upload-progress__meta">
                      <span>{uploadProgress.message}</span>
                      <strong>{uploadProgress.percent}%</strong>
                    </div>
                    <div
                      className="progress"
                      role="progressbar"
                      aria-label="Upload progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={uploadProgress.percent}
                    >
                      <div
                        className="progress__bar"
                        style={{ width: `${uploadProgress.percent}%` }}
                      />
                    </div>
                    <div className="upload-progress__detail">
                      <span>
                        {formatBytes(uploadProgress.loadedBytes)} of {formatBytes(uploadProgress.totalBytes)}
                      </span>
                      <Pill tone="accent">{uploadProgress.phase}</Pill>
                    </div>
                  </div>
                ) : null}
                <ErrorBanner message={uploadError} />
                <div className="form-actions">
                  <button
                    className="button button--primary"
                    type="submit"
                    disabled={uploading || !file}
                  >
                    {uploading ? 'Uploading...' : 'Upload and publish'}
                  </button>
                  {uploading ? (
                    <button className="button button--danger" type="button" onClick={cancelUpload}>
                      Cancel upload
                    </button>
                  ) : null}
                </div>
              </form>
            ) : (
              <p className="form-hint">
                Uploading lesson materials requires the <code>content:upload</code> permission.
              </p>
            )}

            {quota ? (
              <div className="quota-strip">
                <span>
                  Storage: {formatBytes(quota.usedBytes)} used, {formatBytes(quota.reservedBytes)} reserved,{' '}
                  {formatBytes(quota.availableBytes)} available of {formatBytes(quota.quotaBytes)}.
                </span>
              </div>
            ) : null}
          </section>

          <section className="panel" aria-labelledby="video-lessons-heading">
            <div className="panel__heading">
              <h2 id="video-lessons-heading">Video lessons</h2>
              <span className="muted">{videos.length} total</span>
            </div>

            {videos.length === 0 ? (
              <p className="muted">
                No video lessons have been uploaded to this section yet.
              </p>
            ) : (
              <ul className="stack-list">
                {videos.map((lesson) => {
                  const live = videoProgress[lesson.id]
                  const status = live?.status ?? lesson.status
                  const stage = live?.stage ?? lesson.processingStage
                  const percent = live?.percent ?? lesson.processingPercent
                  const duration = live?.durationSeconds ?? lesson.durationSeconds
                  const lessonError = live?.errorMessage ?? lesson.errorMessage
                  const lessonErrorCode = live?.errorCode ?? lesson.errorCode
                  const playable = status === 'playable' || status === 'ready'
                  const openable = playable || canUpload
                  const inFlight =
                    status === 'uploading' ||
                    status === 'quarantined' ||
                    status === 'processing' ||
                    status === 'playable'
                  return (
                    <li key={lesson.id} className="stack-list__item material-item">
                      <div className="lesson-status-cell">
                        <div className="material-title-row">
                          {openable ? (
                            <Link
                              className="item-link"
                              to="/app/lessons/$lessonId"
                              params={{ lessonId: lesson.id }}
                            >
                              {lesson.title}
                            </Link>
                          ) : (
                            <strong>{lesson.title}</strong>
                          )}
                          <Pill tone={lessonStatusTone(status)}>{status}</Pill>
                        </div>
                        <div className="muted small">
                          {formatDuration(duration)} - {stage} - {percent}%
                          {lesson.description ? ` - ${lesson.description}` : ''}
                        </div>
                        {inFlight ? (
                          <div
                            className="progress"
                            role="progressbar"
                            aria-label={`Processing progress for ${lesson.title}`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={percent}
                          >
                            <div className="progress__bar" style={{ width: `${percent}%` }} />
                          </div>
                        ) : null}
                        {status === 'failed' || status === 'infected' ? (
                          <div className="muted small">
                            {lessonErrorCode ?? 'error'}
                            {lessonError ? `: ${lessonError}` : ''}
                          </div>
                        ) : null}
                      </div>
                      <div className="button-row">
                        {openable ? (
                          <Link
                            className="button button--secondary button--small"
                            to="/app/lessons/$lessonId"
                            params={{ lessonId: lesson.id }}
                          >
                            {playable ? 'Watch' : 'Details'}
                          </Link>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}

            {canUpload ? (
              <form
                className="form form--spaced upload-form"
                onSubmit={(event) => void handleVideoUpload(event)}
              >
                <h3 className="form-subheading">Upload video lesson</h3>
                <p className="form-hint">
                  MP4, MOV or MKV up to 4 GB. Files upload in resumable 8 MB chunks, are scanned
                  in quarantine, then transcoded to 240p/360p/720p/1080p HLS with a poster,
                  seek-preview sprite sheet and Whisper captions. The lesson becomes playable as
                  soon as the 360p rendition is ready.
                </p>
                <div className="form-grid">
                  <label className="field">
                    <span>Video file</span>
                    <input
                      ref={videoInputRef}
                      type="file"
                      accept=".mp4,.mov,.mkv,video/mp4,video/quicktime,video/x-matroska"
                      disabled={videoUploading}
                      onChange={(event) => handleVideoFileChange(event.target.files?.[0] ?? null)}
                    />
                  </label>
                  <label className="field">
                    <span>Title</span>
                    <input
                      required
                      maxLength={200}
                      disabled={videoUploading}
                      value={videoTitle}
                      onChange={(event) => setVideoTitle(event.target.value)}
                      placeholder="Lecture 1 - Kinematics"
                    />
                  </label>
                </div>
                <label className="field">
                  <span>Description (optional)</span>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    disabled={videoUploading}
                    value={videoDescription}
                    onChange={(event) => setVideoDescription(event.target.value)}
                    placeholder="Short summary shown with the video lesson"
                  />
                </label>
                {videoUploadProgress ? (
                  <div className="upload-progress" aria-live="polite">
                    <div className="upload-progress__meta">
                      <span>{videoUploadProgress.message}</span>
                      <strong>{videoUploadProgress.percent}%</strong>
                    </div>
                    <div
                      className="progress"
                      role="progressbar"
                      aria-label="Video upload progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={videoUploadProgress.percent}
                    >
                      <div
                        className="progress__bar"
                        style={{ width: `${videoUploadProgress.percent}%` }}
                      />
                    </div>
                    <div className="upload-progress__detail">
                      <span>
                        {formatBytes(videoUploadProgress.loadedBytes)} of{' '}
                        {formatBytes(videoUploadProgress.totalBytes)}
                      </span>
                      <Pill tone="accent">{videoUploadProgress.phase}</Pill>
                    </div>
                  </div>
                ) : null}
                <ErrorBanner message={videoError} />
                <div className="form-actions">
                  <button
                    className="button button--primary"
                    type="submit"
                    disabled={videoUploading || !videoFile}
                  >
                    {videoUploading ? 'Uploading video...' : 'Upload video lesson'}
                  </button>
                  {videoUploading ? (
                    <button
                      className="button button--danger"
                      type="button"
                      onClick={cancelVideoUpload}
                    >
                      Cancel upload
                    </button>
                  ) : null}
                </div>
              </form>
            ) : (
              <p className="form-hint">
                Uploading video lessons requires the <code>content:upload</code> permission.
              </p>
            )}
          </section>

          {hasManageScope && canManage ? (
            <div className="grid grid--two">
              <section className="panel" aria-labelledby="staff-heading">
                <div className="panel__heading">
                  <h2 id="staff-heading">Staff</h2>
                  <span className="muted">{staff.length}</span>
                </div>
                {staff.length === 0 ? (
                  <p className="muted">No teachers or TAs assigned.</p>
                ) : (
                  <ul className="stack-list">
                    {staff.map((member) => (
                      <li key={member.id} className="stack-list__item">
                        <div>
                          <strong>{member.fullName}</strong>
                          <div className="muted small">
                            {member.email ?? member.phone ?? member.userId} - {member.role}
                          </div>
                        </div>
                        <button
                          className="button button--danger button--small"
                          type="button"
                          disabled={manageBusy === `staff-${member.id}`}
                          onClick={() => void removeStaff(member)}
                        >
                          {manageBusy === `staff-${member.id}` ? 'Removing...' : 'Remove'}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <form className="form form--inline form--spaced" onSubmit={(event) => void addStaff(event)}>
                  <label className="field">
                    <span>Member email</span>
                    <input
                      required
                      type="email"
                      value={staffEmail}
                      onChange={(event) => setStaffEmail(event.target.value)}
                      placeholder="teacher@example.com"
                    />
                  </label>
                  <label className="field">
                    <span>Role</span>
                    <select
                      value={staffRole}
                      onChange={(event) => setStaffRole(event.target.value as 'teacher' | 'ta')}
                    >
                      <option value="teacher">Teacher</option>
                      <option value="ta">Teaching assistant</option>
                    </select>
                  </label>
                  <button className="button button--primary" type="submit" disabled={manageBusy === 'staff'}>
                    {manageBusy === 'staff' ? 'Adding...' : 'Add staff'}
                  </button>
                </form>
              </section>

              <section className="panel" aria-labelledby="enrollments-heading">
                <div className="panel__heading">
                  <h2 id="enrollments-heading">Enrollments</h2>
                  <span className="muted">{enrollments.length}</span>
                </div>
                {enrollments.length === 0 ? (
                  <p className="muted">No students enrolled yet.</p>
                ) : (
                  <ul className="stack-list stack-list--compact">
                    {enrollments.map((enrollment) => (
                      <li key={enrollment.id} className="stack-list__item">
                        <div>
                          <strong>{enrollment.fullName}</strong>
                          <div className="muted small">
                            {enrollment.rollNumber ? `Roll ${enrollment.rollNumber} - ` : ''}
                            {enrollment.email ?? enrollment.phone ?? enrollment.studentUserId}
                          </div>
                        </div>
                        <div className="button-row">
                          <Pill tone={enrollment.status === 'active' ? 'ok' : 'warn'}>
                            {enrollment.status}
                          </Pill>
                          <button
                            className="button button--danger button--small"
                            type="button"
                            disabled={manageBusy === `enrollment-${enrollment.id}`}
                            onClick={() => void removeEnrollment(enrollment)}
                          >
                            {manageBusy === `enrollment-${enrollment.id}` ? 'Removing...' : 'Remove'}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                <form className="form form--inline form--spaced" onSubmit={(event) => void addEnrollment(event)}>
                  <label className="field">
                    <span>Student email</span>
                    <input
                      required
                      type="email"
                      value={enrollEmail}
                      onChange={(event) => setEnrollEmail(event.target.value)}
                      placeholder="student@example.com"
                    />
                  </label>
                  <label className="field">
                    <span>Roll number (optional)</span>
                    <input
                      maxLength={64}
                      value={enrollRoll}
                      onChange={(event) => setEnrollRoll(event.target.value)}
                      placeholder="R-001"
                    />
                  </label>
                  <button
                    className="button button--primary"
                    type="submit"
                    disabled={manageBusy === 'enrollment'}
                  >
                    {manageBusy === 'enrollment' ? 'Enrolling...' : 'Enroll student'}
                  </button>
                </form>
              </section>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
