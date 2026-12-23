import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, LoadingScreen, Pill } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import { saveImpersonationSession } from '../../lib/impersonation'
import type { ImpersonationStartResponse, InstitutionMember, MyInstitution } from '../../lib/types'

export const Route = createFileRoute('/app/operator')({ component: OperatorPage })

function OperatorPage() {
  return (
    <Protected>
      <Operator />
    </Protected>
  )
}

function Operator() {
  const { me, api, isImpersonating } = useAuth()
  const [memberships, setMemberships] = useState<MyInstitution[]>([])
  const [userId, setUserId] = useState('')
  const [institutionId, setInstitutionId] = useState(me?.claims.institutionId ?? '')
  const [reason, setReason] = useState('')
  const [members, setMembers] = useState<InstitutionMember[]>([])
  const [membersNote, setMembersNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const isPlatformAdmin = Boolean(me?.platformAdmin)
  const activeInstitutionId = me?.claims.institutionId ?? null

  const loadContext = useCallback(async () => {
    if (!isPlatformAdmin) return
    try {
      const data = await api<{ institutions: MyInstitution[] }>('/institutions')
      setMemberships(data.institutions ?? [])
    } catch {
      setMemberships([])
    }
    if (activeInstitutionId) {
      try {
        const data = await api<{ members: InstitutionMember[] }>('/institutions/current/members')
        setMembers(data.members ?? [])
        setMembersNote(null)
      } catch {
        setMembers([])
        setMembersNote(
          'Member picker unavailable: your role in the active institution cannot list members. You can still paste a user ID.',
        )
      }
    }
  }, [activeInstitutionId, api, isPlatformAdmin])

  useEffect(() => {
    void loadContext()
  }, [loadContext])

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const result = await api<ImpersonationStartResponse>('/operator/impersonate', {
        method: 'POST',
        body: {
          userId: userId.trim(),
          institutionId: institutionId.trim(),
          reason: reason.trim(),
        },
      })
      saveImpersonationSession({
        accessToken: result.accessToken,
        sessionId: result.sessionId,
        expiresAt: result.expiresAt,
        reason: result.impersonation.reason,
        impersonator: result.impersonation.impersonator,
        impersonatedUser: {
          id: result.impersonation.impersonatedUser.id,
          fullName: result.impersonation.impersonatedUser.fullName,
        },
        institution: { id: result.institution.id, name: result.institution.name },
      })
      window.location.assign('/app')
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  if (!isPlatformAdmin) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Platform operator</p>
            <h1>Impersonation</h1>
          </div>
        </div>
        <div className="panel">
          <p className="muted">
            Only platform super admins can start support impersonation sessions.
          </p>
          <Link className="button button--secondary" to="/app">
            Back to dashboard
          </Link>
        </div>
      </div>
    )
  }

  if (isImpersonating) {
    return (
      <div className="page">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Platform operator</p>
            <h1>Impersonation</h1>
          </div>
          <Pill tone="warn">Session active</Pill>
        </div>
        <div className="panel">
          <p className="muted">
            You are already impersonating a user. Nested impersonation is not allowed; exit the
            current session from the banner first.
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
          <p className="eyebrow">Platform operator</p>
          <h1>Start an impersonation session</h1>
          <p className="section-note">
            Audited support access: 30-minute hard expiry, no refresh token, visible banner, and
            both identities recorded on start and end.
          </p>
        </div>
        <Pill tone="warn">Audited</Pill>
      </div>

      <ErrorBanner message={error} />

      <div className="grid grid--two">
        <section className="panel" aria-labelledby="launch-heading">
          <div className="panel__heading">
            <h2 id="launch-heading">Session details</h2>
          </div>
          <form className="form" onSubmit={(event) => void handleSubmit(event)}>
            <label className="field">
              <span>Target user ID</span>
              <input
                required
                value={userId}
                onChange={(event) => setUserId(event.target.value)}
                placeholder="UUID of the institution member"
              />
            </label>
            <label className="field">
              <span>Institution ID</span>
              <input
                required
                value={institutionId}
                onChange={(event) => setInstitutionId(event.target.value)}
                placeholder="UUID of the institution"
                list="operator-institution-options"
              />
              <datalist id="operator-institution-options">
                {memberships.map((membership) => (
                  <option key={membership.id} value={membership.id}>
                    {membership.name}
                  </option>
                ))}
              </datalist>
            </label>
            {activeInstitutionId ? (
              <button
                className="link-button"
                type="button"
                onClick={() => setInstitutionId(activeInstitutionId)}
              >
                Use my active institution ({activeInstitutionId})
              </button>
            ) : null}
            <label className="field">
              <span>Reason (recorded in the audit log)</span>
              <textarea
                required
                minLength={3}
                maxLength={500}
                rows={3}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Support ticket #1234 - parent reports missing grade"
              />
            </label>
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? 'Starting session...' : 'Start impersonation (30 minutes)'}
            </button>
            <p className="form-hint">
              The target must have an active membership in the institution. You cannot impersonate
              yourself, another platform admin, or an under-18 account without guardian consent.
            </p>
          </form>
        </section>

        <section className="panel" aria-labelledby="picker-heading">
          <div className="panel__heading">
            <h2 id="picker-heading">Pick from active institution</h2>
            <span className="muted">{members.length} member{members.length === 1 ? '' : 's'}</span>
          </div>
          {membersNote ? <p className="form-hint">{membersNote}</p> : null}
          {members.length === 0 ? (
            <p className="muted">
              {activeInstitutionId
                ? 'No members available to pick. Paste the target user ID instead.'
                : 'No active institution selected; paste the target user ID instead.'}
            </p>
          ) : (
            <ul className="stack-list stack-list--compact">
              {members.map((member) => (
                <li key={member.membershipId} className="stack-list__item">
                  <div>
                    <strong>{member.fullName}</strong>
                    <div className="muted small">
                      {member.email ?? member.phone ?? member.userId} - {member.role} - {member.status}
                    </div>
                  </div>
                  <button
                    className="button button--secondary button--small"
                    type="button"
                    disabled={member.status !== 'active' || member.userId === me?.user.id}
                    onClick={() => {
                      setUserId(member.userId)
                      if (activeInstitutionId) setInstitutionId(activeInstitutionId)
                    }}
                  >
                    Use
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {busy ? <LoadingScreen label="Creating audited session..." /> : null}
    </div>
  )
}
