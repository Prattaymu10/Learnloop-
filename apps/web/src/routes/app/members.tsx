import { useCallback, useEffect, useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, LoadingScreen, Pill, formatDate } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage, isApiError } from '../../lib/api'
import type { InstitutionMember } from '../../lib/types'

export const Route = createFileRoute('/app/members')({ component: MembersPage })

function MembersPage() {
  return (
    <Protected>
      <Members />
    </Protected>
  )
}

function Members() {
  const { me, api } = useAuth()
  const institutionId = me?.claims.institutionId ?? null
  const [members, setMembers] = useState<InstitutionMember[]>([])
  const [loading, setLoading] = useState(Boolean(institutionId))
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!institutionId) return
    setLoading(true)
    setError(null)
    try {
      const data = await api<{ members: InstitutionMember[] }>('/institutions/current/members')
      setMembers(data.members ?? [])
    } catch (err) {
      if (isApiError(err) && err.status === 403) {
        setError(
          'Your role does not include the user:invite permission needed to list members. Platform admins can use audited impersonation to view this page as an authorised user.',
        )
      } else {
        setError(errorMessage(err))
      }
      setMembers([])
    } finally {
      setLoading(false)
    }
  }, [api, institutionId])

  useEffect(() => {
    void load()
  }, [load])

  if (!institutionId) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Members</p>
            <h1>Institution members</h1>
          </div>
        </div>
        <div className="panel">
          <p className="muted">Select an institution first to see its members.</p>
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
          <p className="eyebrow">Members</p>
          <h1>Institution members</h1>
          <p className="section-note">
            Roles and membership status for the active institution. Listing requires{' '}
            <code>user:invite</code>.
          </p>
        </div>
        <button className="button button--secondary button--small" type="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <ErrorBanner message={error} />

      {loading ? (
        <LoadingScreen label="Loading members..." />
      ) : members.length === 0 ? (
        !error ? <div className="panel muted">No members found.</div> : null
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Contact</th>
                <th>Role</th>
                <th>Status</th>
                <th>Joined</th>
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr key={member.membershipId}>
                  <td>
                    <strong>{member.fullName}</strong>
                    <div className="muted small">{member.userId}</div>
                  </td>
                  <td>
                    <div>{member.email ?? 'No email'}</div>
                    <div className="muted small">{member.phone ?? 'No phone'}</div>
                  </td>
                  <td>
                    <Pill tone="accent">{member.role}</Pill>
                  </td>
                  <td>
                    <Pill tone={member.status === 'active' ? 'ok' : 'warn'}>{member.status}</Pill>
                  </td>
                  <td>{formatDate(member.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
