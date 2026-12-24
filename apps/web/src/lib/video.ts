import { API_BASE, rawRequest } from './api'
import { cancelUploadSession, putChunk, sleep } from './materials'
import type {
  PlaybackSession,
  ProcessingIssue,
  UploadRecord,
  UploadStatusResponse,
  VideoLesson,
  VideoLessonCreateResponse,
  VideoLessonProgress,
} from './types'

export interface VideoUploadProgress {
  phase: 'starting' | 'uploading' | 'finalizing' | 'scanning'
  loadedBytes: number
  totalBytes: number
  percent: number
  chunkIndex: number | null
  totalChunks: number
  message: string
}

function cancelledError(): Error {
  return new Error('Upload cancelled.')
}

function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('cancel')
}

export { isCancelled as isVideoUploadCancelled }

/**
 * Teacher video upload (Phase 3): creates the lesson in `uploading` state with a
 * lesson-context resumable upload session, PUTs missing chunks with byte-level
 * progress, completes the upload and waits for the quarantine scan. Once clean,
 * the lifecycle hook enqueues probe -> GOP chunk transcode -> HLS assembly in
 * the background; poll `GET /lessons/:id/progress` for live pipeline progress.
 */
export async function uploadVideoLesson(options: {
  token: string
  sectionId: string
  file: File
  title: string
  description?: string
  signal?: AbortSignal
  onProgress?: (progress: VideoUploadProgress) => void
}): Promise<{ lesson: VideoLesson; upload: UploadRecord }> {
  const { token, sectionId, file, title, description, signal, onProgress } = options
  const totalBytes = file.size
  const report = (
    phase: VideoUploadProgress['phase'],
    loadedBytes: number,
    message: string,
    chunkIndex: number | null = null,
    totalChunks = 0,
  ): void => {
    const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0
    onProgress?.({
      phase,
      loadedBytes,
      totalBytes,
      percent,
      chunkIndex,
      totalChunks,
      message,
    })
  }

  report('starting', 0, 'Creating lesson and reserving storage...')
  const created = await rawRequest<VideoLessonCreateResponse>('/lessons', {
    method: 'POST',
    token,
    body: {
      sectionId,
      title: title.trim() || file.name.replace(/\.[^.]+$/, ''),
      ...(description?.trim() ? { description: description.trim() } : {}),
      filename: file.name,
      sizeBytes: file.size,
      ...(file.type ? { mimeType: file.type } : {}),
    },
  })
  const { uploadSession: session } = created
  const chunkSize = session.chunkSizeBytes
  const totalChunks = session.totalChunks
  const uploadedSet = new Set(session.receivedChunks)
  let loadedBytes = 0
  for (const index of uploadedSet) {
    const start = index * chunkSize
    const end = Math.min(start + chunkSize, totalBytes)
    loadedBytes += Math.max(0, end - start)
  }
  report(
    'uploading',
    loadedBytes,
    totalChunks <= 1 ? 'Uploading video...' : `Uploading chunk 0 of ${totalChunks}...`,
    uploadedSet.size > 0 ? uploadedSet.size - 1 : 0,
    totalChunks,
  )

  try {
    for (let index = 0; index < totalChunks; index += 1) {
      if (uploadedSet.has(index)) continue
      if (signal?.aborted) throw cancelledError()
      const start = index * chunkSize
      const end = Math.min(start + chunkSize, totalBytes)
      const chunk = file.slice(start, end)
      const baseBytes = loadedBytes
      report(
        'uploading',
        baseBytes,
        `Uploading chunk ${index + 1} of ${totalChunks}...`,
        index,
        totalChunks,
      )
      await putChunk(token, session.id, index, chunk, signal, (chunkLoaded) => {
        report(
          'uploading',
          Math.min(totalBytes, baseBytes + Math.min(chunkLoaded, end - start)),
          `Uploading chunk ${index + 1} of ${totalChunks}...`,
          index,
          totalChunks,
        )
      })
      loadedBytes += end - start
      uploadedSet.add(index)
    }

    report('finalizing', totalBytes, 'Assembling video and verifying checksum...', null, totalChunks)
    const completed = await rawRequest<{ upload: UploadRecord; alreadyCompleted: boolean }>(
      `/uploads/${session.id}/complete`,
      { method: 'POST', token },
    )
    let upload = completed.upload
    if (upload.status === 'quarantined' || upload.status === 'scanning') {
      report('scanning', totalBytes, 'Scanning video for malware...', null, totalChunks)
      let attempts = 0
      while ((upload.status === 'quarantined' || upload.status === 'scanning') && attempts < 240) {
        if (signal?.aborted) throw cancelledError()
        await sleep(1000)
        attempts += 1
        const status = await rawRequest<UploadStatusResponse>(`/uploads/${session.id}`, { token })
        if (status.upload) upload = status.upload
      }
    }
    return { lesson: created.lesson, upload }
  } catch (error) {
    if (isCancelled(error)) {
      await cancelUploadSession(token, session.id)
    }
    throw error
  }
}

export async function listVideoLessons(
  token: string,
  sectionId?: string,
): Promise<VideoLesson[]> {
  const query = sectionId ? `?sectionId=${encodeURIComponent(sectionId)}` : ''
  const response = await rawRequest<{ lessons: VideoLesson[] }>(`/lessons${query}`, { token })
  return response.lessons ?? []
}

export async function getVideoLessonProgress(
  token: string,
  lessonId: string,
): Promise<VideoLessonProgress> {
  return rawRequest<VideoLessonProgress>(`/lessons/${lessonId}/progress`, { token })
}

export async function getVideoLesson(token: string, lessonId: string): Promise<VideoLesson> {
  const response = await rawRequest<{ lesson: VideoLesson }>(`/lessons/${lessonId}`, { token })
  return response.lesson
}

export async function createPlaybackSession(
  token: string,
  lessonId: string,
): Promise<PlaybackSession> {
  return rawRequest<PlaybackSession>(`/lessons/${lessonId}/playback`, { token })
}

export async function listProcessingIssues(token: string): Promise<ProcessingIssue[]> {
  const response = await rawRequest<{ issues: ProcessingIssue[] }>('/admin/video/issues', { token })
  return response.issues ?? []
}

export async function retryProcessingIssue(token: string, lessonId: string): Promise<void> {
  await rawRequest(`/admin/video/issues/${lessonId}/retry`, { method: 'POST', token })
}

export async function discardProcessingIssue(token: string, lessonId: string): Promise<void> {
  await rawRequest(`/admin/video/issues/${lessonId}/discard`, { method: 'POST', token })
}

/** Absolute URL for a signed playback path returned by the API. */
export function playbackUrl(path: string | null | undefined): string {
  if (!path) return ''
  if (/^https?:\/\//i.test(path)) return path
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`
}

export function lessonStatusTone(
  status: string,
): 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' {
  if (status === 'ready') return 'ok'
  if (status === 'playable') return 'accent'
  if (status === 'failed' || status === 'infected') return 'danger'
  if (status === 'processing' || status === 'quarantined') return 'warn'
  return 'neutral'
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '--:--'
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}
