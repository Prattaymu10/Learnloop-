import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, InfoRow, LoadingScreen, Pill, SuccessBanner, formatDate } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import type { CurrentInstitutionResponse } from '../../lib/types'

export const Route = createFileRoute('/app/institution')({ component: InstitutionPage })

function InstitutionPage() {
  return (
    <Protected>
      <Institution />
    </Protected>
  )
}

function formatBytes(value: string | number | null): string {
  if (value === null || value === undefined) return 'Not set'
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Not set'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`
}

function Institution() {
  const { me, api } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const canManage = Boolean(me?.claims.scopes['course:manage'])
  const [data, setData] = useState<CurrentInstitutionResponse | null>(null)
  const [loading, setLoading] = useState(Boolean(institutionId))
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [branchName, setBranchName] = useState('')
  const [branchCode, setBranchCode] = useState('')
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const response = await api<CurrentInstitutionResponse>('/institutions/current')
      setData(response)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [api, institutionId])

  useEffect(() => {
    void load()
  }, [load])

  async function createBranch(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setCreating(true)
    try {
      await api('/institutions/current/branches', {
        method: 'POST',
        body: { name: branchName.trim(), code: branchCode.trim() },
      })
      setBranchName('')
      setBranchCode('')
      setNotice('Branch created.')
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  if (!institutionId) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Institution</p>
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
          <p className="eyebrow">Institution</p>
          <h1>{data?.institution.name ?? 'Active institution'}</h1>
          <p className="section-note">Tenant settings and branches for the active institution.</p>
        </div>
        <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {loading && !data ? (
        <LoadingScreen label="Loading institution..." />
      ) : data ? (
        <>
          <section className="panel" aria-labelledby="details-heading">
            <div className="panel__heading">
              <h2 id="details-heading">Details</h2>
              <Pill tone="ok">{data.institution.plan}</Pill>
            </div>
            <dl className="info-list">
              <InfoRow label="Name">{data.institution.name}</InfoRow>
              <InfoRow label="Slug">{data.institution.slug}</InfoRow>
              <InfoRow label="Timezone">{data.institution.timezone}</InfoRow>
              <InfoRow label="Plan">{data.institution.plan}</InfoRow>
              <InfoRow label="Admin 2FA required">
                {data.institution.requireAdmin2fa ? 'Yes' : 'No'}
              </InfoRow>
              <InfoRow label="Storage quota">
                {formatBytes(data.institution.storageQuotaBytes)}
              </InfoRow>
              <InfoRow label="Created">{formatDate(data.institution.createdAt)}</InfoRow>
              <InfoRow label="Institution ID">
                <code>{data.institution.id}</code>
              </InfoRow>
            </dl>
          </section>

          <section className="panel" aria-labelledby="branches-heading">
            <div className="panel__heading">
              <h2 id="branches-heading">Branches</h2>
              <span className="muted">{data.branches.length} branch{data.branches.length === 1 ? '' : 'es'}</span>
            </div>
            {data.branches.length === 0 ? (
              <p className="muted">No branches yet.</p>
            ) : (
              <ul className="stack-list">
                {data.branches.map((branch) => (
                  <li key={branch.id} className="stack-list__item">
                    <div>
                      <strong>{branch.name}</strong>
                      <div className="muted small">
                        Code {branch.code} - created {formatDate(branch.createdAt)}
                      </div>
                    </div>
                    <Pill>{branch.code}</Pill>
                  </li>
                ))}
              </ul>
            )}

            {canManage ? (
              <form className="form form--inline form--spaced" onSubmit={(event) => void createBranch(event)}>
                <label className="field">
                  <span>Branch name</span>
                  <input
                    required
                    value={branchName}
                    onChange={(event) => setBranchName(event.target.value)}
                    placeholder="Main Campus"
                  />
                </label>
                <label className="field">
                  <span>Branch code</span>
                  <input
                    required
                    pattern="[A-Za-z0-9_-]+"
                    maxLength={24}
                    value={branchCode}
                    onChange={(event) => setBranchCode(event.target.value)}
                    placeholder="MAIN"
                  />
                </label>
                <button className="button button--primary" type="submit" disabled={creating}>
                  {creating ? 'Adding...' : 'Add branch'}
                </button>
              </form>
            ) : (
              <p className="form-hint">
                Adding branches requires the <code>course:manage</code> permission.
              </p>
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}
