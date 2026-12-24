import { useCallback, useEffect, useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, LoadingScreen, Pill, SuccessBanner, formatDate } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import {
  downloadMaterial,
  fileKindLabel,
  formatBytes,
} from '../../lib/materials'
import type { Material, StorageQuota } from '../../lib/types'

export const Route = createFileRoute('/app/library')({ component: LibraryPage })

function LibraryPage() {
  return (
    <Protected>
      <TeacherLibrary />
    </Protected>
  )
}

function TeacherLibrary() {
  const { me, api, token } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const canUpload = Boolean(me?.claims.scopes['content:upload'])
  const [materials, setMaterials] = useState<Material[]>([])
  const [quota, setQuota] = useState<StorageQuota | null>(null)
  const [loading, setLoading] = useState(Boolean(institutionId))
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const data = await api<{ materials: Material[] }>('/materials?uploadedByMe=true')
      setMaterials(data.materials ?? [])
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

  async function handleDelete(material: Material): Promise<void> {
    if (!window.confirm(`Delete "${material.title}" from ${material.sectionName}?`)) return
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

  if (!institutionId) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">My uploads</p>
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

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Teacher library</p>
          <h1>My uploads</h1>
          <p className="section-note">
            Every clean lesson material you uploaded across the sections you can access.
          </p>
        </div>
        <div className="button-row">
          <Link className="button button--secondary button--small" to="/app/courses">
            Courses &amp; sections
          </Link>
          <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {quota ? (
        <section className="panel" aria-labelledby="library-quota-heading">
          <div className="panel__heading">
            <h2 id="library-quota-heading">Storage</h2>
            <span className="muted">
              {formatBytes(quota.usedBytes)} used / {formatBytes(quota.quotaBytes)}
            </span>
          </div>
          <div className="grid grid--three">
            <div className="stat">
              <span className="stat__label">Used</span>
              <strong>{formatBytes(quota.usedBytes)}</strong>
            </div>
            <div className="stat">
              <span className="stat__label">Reserved</span>
              <strong>{formatBytes(quota.reservedBytes)}</strong>
            </div>
            <div className="stat">
              <span className="stat__label">Available</span>
              <strong>{formatBytes(quota.availableBytes)}</strong>
            </div>
          </div>
        </section>
      ) : null}

      <section className="panel" aria-labelledby="library-materials-heading">
        <div className="panel__heading">
          <h2 id="library-materials-heading">Materials uploaded by me</h2>
          <span className="muted">{materials.length}</span>
        </div>
        {loading ? (
          <LoadingScreen label="Loading your library..." />
        ) : materials.length === 0 ? (
          <div className="viewer-fallback">
            <p className="muted">
              You have not published any lesson materials yet. Open a section you teach and use the
              upload form to publish PDF, DOCX or PPTX materials.
            </p>
            {canUpload ? (
              <Link className="button button--secondary" to="/app/courses">
                Choose a section
              </Link>
            ) : null}
          </div>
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
                    {formatDate(material.createdAt)} -{' '}
                    <Link
                      to="/app/sections/$sectionId"
                      params={{ sectionId: material.sectionId }}
                    >
                      {material.sectionName}
                    </Link>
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
                      onClick={() => void handleDelete(material)}
                    >
                      {deletingId === material.id ? 'Deleting...' : 'Delete'}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
