import { useCallback, useEffect, useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../../components/auth-provider'
import { ErrorBanner, InfoRow, LoadingScreen, Pill, formatDate } from '../../../components/feedback'
import { Protected } from '../../../components/protected'
import { errorMessage } from '../../../lib/api'
import {
  downloadMaterial,
  fetchMaterialBlob,
  fileKindLabel,
  formatBytes,
} from '../../../lib/materials'
import type { Material } from '../../../lib/types'

export const Route = createFileRoute('/app/materials/$materialId')({ component: MaterialPage })

function MaterialPage() {
  return (
    <Protected>
      <MaterialViewer />
    </Protected>
  )
}

function MaterialViewer() {
  const { materialId } = Route.useParams()
  const { me, api, token } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const [material, setMaterial] = useState<Material | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'ready' | 'unsupported' | 'error'>('idle')
  const [previewError, setPreviewError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const data = await api<{ material: Material }>(`/materials/${materialId}`)
      setMaterial(data.material)
    } catch (err) {
      setError(errorMessage(err))
      setMaterial(null)
    } finally {
      setLoading(false)
    }
  }, [api, institutionId, materialId])

  useEffect(() => {
    void load()
  }, [load])

  const kind = material ? fileKindLabel(material.mimeType, material.originalFilename) : ''
  const previewable = kind === 'PDF' || kind === 'PNG' || kind === 'JPEG'

  useEffect(() => {
    if (!material || !token) return
    let cancelled = false
    let objectUrl: string | null = null
    if (!previewable) {
      setPreviewState('unsupported')
      setPreviewUrl(null)
      return
    }
    setPreviewState('loading')
    setPreviewError(null)
    fetchMaterialBlob(token, material.id, 'inline')
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setPreviewUrl(objectUrl)
        setPreviewState('ready')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setPreviewError(errorMessage(err))
        setPreviewState('error')
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [material, previewable, token])

  async function handleDownload(): Promise<void> {
    if (!material || !token) return
    setDownloading(true)
    setDownloadError(null)
    try {
      await downloadMaterial(token, material)
    } catch (err) {
      setDownloadError(errorMessage(err))
    } finally {
      setDownloading(false)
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
            {material ? (
              <>
                {' / '}
                <Link to="/app/sections/$sectionId" params={{ sectionId: material.sectionId }}>
                  {material.sectionName}
                </Link>
              </>
            ) : null}
            {material ? ` / ${material.title}` : ''}
          </p>
          <h1>{material ? material.title : loading ? 'Loading material...' : 'Material unavailable'}</h1>
          {material ? (
            <p className="section-note">
              {kind} - {formatBytes(material.sizeBytes)} - {material.originalFilename}
            </p>
          ) : null}
        </div>
        {material ? (
          <div className="button-row">
            <button
              className="button button--primary button--small"
              type="button"
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              {downloading ? 'Downloading...' : 'Download'}
            </button>
            <Link
              className="button button--secondary button--small"
              to="/app/sections/$sectionId"
              params={{ sectionId: material.sectionId }}
            >
              Back to section
            </Link>
          </div>
        ) : null}
      </div>

      <ErrorBanner message={error} />
      <ErrorBanner message={downloadError} />

      {loading ? (
        <LoadingScreen label="Loading material..." />
      ) : !material ? (
        <div className="panel">
          <p className="muted">This material is not visible to your account or was deleted.</p>
          <Link className="button button--secondary" to="/app/courses">
            Back to courses
          </Link>
        </div>
      ) : (
        <>
          <section className="panel" aria-labelledby="viewer-heading">
            <div className="panel__heading">
              <h2 id="viewer-heading">Viewer</h2>
              <Pill tone="accent">{kind}</Pill>
            </div>
            {previewState === 'loading' ? (
              <LoadingScreen label="Preparing secure preview..." />
            ) : previewState === 'error' ? (
              <ErrorBanner message={previewError} />
            ) : previewState === 'unsupported' ? (
              <div className="viewer-fallback">
                <p>
                  In-browser preview is available for PDF and image materials. {kind} files can be
                  downloaded and opened in their native application.
                </p>
                <button
                  className="button button--primary"
                  type="button"
                  disabled={downloading}
                  onClick={() => void handleDownload()}
                >
                  {downloading ? 'Downloading...' : `Download ${kind}`}
                </button>
              </div>
            ) : previewUrl ? (
              kind === 'PDF' ? (
                <iframe
                  className="viewer-frame"
                  title={`Preview of ${material.title}`}
                  src={previewUrl}
                />
              ) : (
                <div className="viewer-image-wrap">
                  <img
                    className="viewer-image"
                    src={previewUrl}
                    alt={`Preview of ${material.title}`}
                  />
                </div>
              )
            ) : null}
          </section>

          <section className="panel" aria-labelledby="material-meta-heading">
            <div className="panel__heading">
              <h2 id="material-meta-heading">Material details</h2>
              <Pill tone="ok">Clean</Pill>
            </div>
            <dl className="info-list">
              <InfoRow label="Section">
                <Link to="/app/sections/$sectionId" params={{ sectionId: material.sectionId }}>
                  {material.sectionName}
                </Link>
              </InfoRow>
              <InfoRow label="Original filename">{material.originalFilename}</InfoRow>
              <InfoRow label="MIME type">{material.mimeType ?? 'Unknown'}</InfoRow>
              <InfoRow label="Size">{formatBytes(material.sizeBytes)}</InfoRow>
              <InfoRow label="Description">{material.description ?? 'No description'}</InfoRow>
              <InfoRow label="Published">{formatDate(material.createdAt)}</InfoRow>
              <InfoRow label="SHA-256">
                <code className="hash-value">{material.sha256}</code>
              </InfoRow>
            </dl>
          </section>
        </>
      )}
    </div>
  )
}
