import { API_BASE, ApiError, rawRequest } from './api'
import type {
  Material,
  StartUploadResponse,
  UploadRecord,
  UploadStatusResponse,
} from './types'

export interface UploadProgress {
  phase: 'starting' | 'uploading' | 'finalizing' | 'scanning' | 'publishing'
  loadedBytes: number
  totalBytes: number
  percent: number
  chunkIndex: number | null
  totalChunks: number
  message: string
}

export interface UploadOutcome {
  upload: UploadRecord
  material: Material | null
}

async function readProblem(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = {}
    }
  }
  const title = typeof parsed.title === 'string' ? parsed.title : 'Request failed'
  const detail = typeof parsed.detail === 'string' && parsed.detail ? parsed.detail : title
  return new ApiError(response.status, title, detail, {
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
  })
}

function cancelledError(): ApiError {
  return new ApiError(0, 'Upload cancelled', 'The upload was cancelled.')
}

/** PUTs one chunk with byte-level progress using XHR (fetch has no upload progress). */
export function putChunk(
  token: string,
  sessionId: string,
  chunkIndex: number,
  chunk: Blob,
  signal: AbortSignal | undefined,
  onChunkProgress: (loaded: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError())
      return
    }
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', `${API_BASE}/uploads/${sessionId}/chunks/${chunkIndex}`)
    xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.withCredentials = true
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onChunkProgress(event.loaded)
    }
    const onAbort = (): void => {
      xhr.abort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    xhr.onload = () => {
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve()
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(xhr.responseText) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      const title = typeof parsed.title === 'string' ? parsed.title : 'Chunk upload failed'
      const detail = typeof parsed.detail === 'string' && parsed.detail ? parsed.detail : title
      reject(
        new ApiError(xhr.status, title, detail, {
          code: typeof parsed.code === 'string' ? parsed.code : undefined,
        }),
      )
    }
    xhr.onerror = () => {
      cleanup()
      reject(
        new ApiError(
          xhr.status,
          'Network error',
          'Could not reach the LearnLoop API while uploading a chunk.',
        ),
      )
    }
    xhr.onabort = () => {
      cleanup()
      reject(cancelledError())
    }
    xhr.send(chunk)
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function cancelUploadSession(token: string, sessionId: string): Promise<void> {
  try {
    await rawRequest(`/uploads/${sessionId}`, { method: 'DELETE', token })
  } catch {
    // Best-effort abort: the housekeeping job expires abandoned sessions after 24 h.
  }
}

/**
 * Resumable lesson material upload (8 MB chunks):
 * start session -> PUT missing chunks with progress -> complete/verify/scan -> publish.
 */
export async function uploadLessonMaterial(options: {
  token: string
  sectionId: string
  file: File
  title: string
  description?: string
  signal?: AbortSignal
  onProgress?: (progress: UploadProgress) => void
}): Promise<UploadOutcome> {
  const { token, sectionId, file, title, description, signal, onProgress } = options
  const totalBytes = file.size
  const report = (
    phase: UploadProgress['phase'],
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

  report('starting', 0, 'Reserving storage and opening upload session...')
  const started = await rawRequest<StartUploadResponse>('/uploads', {
    method: 'POST',
    token,
    body: {
      context: 'lesson',
      sectionId,
      filename: file.name,
      sizeBytes: file.size,
      ...(file.type ? { mimeType: file.type } : {}),
    },
  })
  const { session } = started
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
    totalChunks <= 1 ? 'Uploading file...' : `Uploading chunk 0 of ${totalChunks}...`,
    uploadedSet.size > 0 ? uploadedSet.size - 1 : 0,
    totalChunks,
  )

  let sessionId = session.id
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
      await putChunk(token, sessionId, index, chunk, signal, (chunkLoaded) => {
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
      report(
        'uploading',
        loadedBytes,
        `Chunk ${index + 1} of ${totalChunks} uploaded.`,
        index,
        totalChunks,
      )
    }

    report('finalizing', totalBytes, 'Assembling file and verifying checksum...', null, totalChunks)
    const completed = await rawRequest<{ upload: UploadRecord; alreadyCompleted: boolean }>(
      `/uploads/${sessionId}/complete`,
      { method: 'POST', token },
    )
    let upload = completed.upload
    if (upload.status === 'quarantined' || upload.status === 'scanning') {
      report('scanning', totalBytes, 'Scanning file for malware...', null, totalChunks)
      let attempts = 0
      while (
        (upload.status === 'quarantined' || upload.status === 'scanning') &&
        attempts < 240
      ) {
        if (signal?.aborted) throw cancelledError()
        await sleep(1000)
        attempts += 1
        const status = await rawRequest<UploadStatusResponse>(`/uploads/${sessionId}`, { token })
        if (status.upload) upload = status.upload
      }
    }
    if (upload.status !== 'clean') {
      return { upload, material: null }
    }

    report('publishing', totalBytes, 'Publishing material to the section...', null, totalChunks)
    const material = await rawRequest<Material>('/materials', {
      method: 'POST',
      token,
      body: {
        uploadId: upload.id,
        sectionId,
        title: title.trim() || file.name.replace(/\.[^.]+$/, ''),
        ...(description?.trim() ? { description: description.trim() } : {}),
      },
    })
    report('publishing', totalBytes, 'Published.', null, totalChunks)
    return { upload, material }
  } catch (error) {
    if (error instanceof ApiError && error.code === undefined && error.message.includes('cancelled')) {
      await cancelUploadSession(token, sessionId)
    }
    throw error
  }
}

/** Streams an authorised material download into a Blob. */
export async function fetchMaterialBlob(
  token: string,
  materialId: string,
  disposition: 'attachment' | 'inline' = 'attachment',
  signal?: AbortSignal,
): Promise<Blob> {
  const query = disposition === 'inline' ? '?disposition=inline' : ''
  const response = await fetch(`${API_BASE}/materials/${materialId}/download${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: 'include',
    signal,
  })
  if (!response.ok) {
    throw await readProblem(response)
  }
  return response.blob()
}

export async function downloadMaterial(
  token: string,
  material: Pick<Material, 'id' | 'originalFilename'>,
): Promise<void> {
  const blob = await fetchMaterialBlob(token, material.id, 'attachment')
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = material.originalFilename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

export function formatBytes(bytes: number | string | null | undefined): string {
  if (bytes === null || bytes === undefined) return 'Not set'
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`
}

export function fileKindLabel(mimeType: string | null, filename?: string): string {
  const lower = filename?.toLowerCase() ?? ''
  if (mimeType === 'application/pdf' || lower.endsWith('.pdf')) return 'PDF'
  if (mimeType?.includes('wordprocessing') || lower.endsWith('.docx')) return 'DOCX'
  if (mimeType?.includes('presentation') || lower.endsWith('.pptx')) return 'PPTX'
  if (mimeType === 'image/png' || lower.endsWith('.png')) return 'PNG'
  if (mimeType === 'image/jpeg' || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'JPEG'
  if (mimeType === 'image/webp' || lower.endsWith('.webp')) return 'WebP'
  return 'FILE'
}
