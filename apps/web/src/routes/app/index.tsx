import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, InfoRow, LoadingScreen, Pill, SuccessBanner, formatDate } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import type { MyInstitution, SwitchInstitutionResponse } from '../../lib/types'

export const Route = createFileRoute('/app/')({ component: DashboardPage })

function DashboardPage() {
  return (
    <Protected>
      <Dashboard />
    </Protected>
  )
}

function Dashboard() {
  const { me, user, api, establishSession, isImpersonating } = useAuth()
  const navigate = useNavigate()
  const [memberships, setMemberships] = useState<MyInstitution[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [institutionName, setInstitutionName] = useState('')
  const [timezone, setTimezone] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Dhaka'
    } catch {
      return 'Asia/Dhaka'
    }
  })
  const [creating, setCreating] = useState(false)

  const activeInstitutionId = me?.claims.institutionId ?? null
  const activeMembership =
    memberships.find((item) => item.id === activeInstitutionId) ?? null

  const loadMemberships = useCallback(async () => {
    try {
      const data = await api<{ institutions: MyInstitution[] }>('/institutions')
      setMemberships(data.institutions ?? [])
    } catch {
      setMemberships([])
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void loadMemberships()
  }, [loadMemberships, me?.user.id])

  async function enterInstitution(institutionId: string): Promise<void> {
    setSwitchingId(institutionId)
    setError(null)
    setNotice(null)
    try {
      const result = await api<SwitchInstitutionResponse>('/auth/switch-institution', {
        method: 'POST',
        body: { institutionId },
      })
      await establishSession({ accessToken: result.accessToken })
      await loadMemberships()
      setNotice(`Now working in ${result.institution.name}.`)
      await navigate({ to: '/app' })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSwitchingId(null)
    }
  }

  async function createInstitution(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setCreating(true)
    try {
      const result = await api<{ institution: { id: string; name: string } }>('/institutions', {
        method: 'POST',
        body: { name: institutionName.trim(), timezone: timezone.trim() },
      })
      setInstitutionName('')
      await enterInstitution(result.institution.id)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  if (loading) return <LoadingScreen label="Loading your workspace..." />

  const scopes = me?.claims.scopes ?? {}
  const incomplete = Boolean(user && (!user.profileComplete || user.guardianConsentRequired))

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Dashboard</p>
          <h1>Hello, {user?.fullName}</h1>
          <p className="section-note">
            {activeInstitutionId
              ? `You are working in ${activeMembership?.name ?? 'your active institution'} as ${me?.claims.role ?? 'a member'}.`
              : 'Choose an institution below, or create a new one to get started.'}
          </p>
        </div>
        {me?.claims.role ? <Pill tone="accent">{me.claims.role}</Pill> : null}
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {incomplete ? (
        <div className="alert alert--warning" role="status">
          <strong>Complete your profile.</strong> {user?.profileComplete ? '' : 'Add your date of birth and any required guardian consent. '}
          <Link to="/app/profile">Open profile</Link>
        </div>
      ) : null}

      {isImpersonating && me?.impersonation ? (
        <div className="alert alert--warning" role="status">
          <strong>Support session active.</strong> You are viewing as {user?.fullName}; every action
          is recorded under both your operator account and this user. Exit from the banner above.
        </div>
      ) : null}

      <div className="grid grid--two">
        <section className="panel" aria-labelledby="workspace-heading">
          <div className="panel__heading">
            <h2 id="workspace-heading">Institutions</h2>
            <span className="muted">{memberships.length} membership{memberships.length === 1 ? '' : 's'}</span>
          </div>
          {memberships.length === 0 ? (
            <p className="muted">
              You do not have an active membership yet. Create an institution below, or ask an
              administrator to invite you.
            </p>
          ) : (
            <ul className="stack-list">
              {memberships.map((membership) => {
                const isActive = membership.id === activeInstitutionId
                return (
                  <li key={membership.id} className={`stack-list__item${isActive ? ' stack-list__item--active' : ''}`}>
                    <div>
                      <strong>{membership.name}</strong>
                      <div className="muted small">
                        {membership.slug} - {membership.timezone} - {membership.role}
                        {membership.status !== 'active' ? ` - ${membership.status}` : ''}
                      </div>
                    </div>
                    {isActive ? (
                      <Pill tone="ok">Active</Pill>
                    ) : (
                      <button
                        className="button button--secondary button--small"
                        type="button"
                        disabled={membership.status !== 'active' || switchingId !== null || isImpersonating}
                        onClick={() => void enterInstitution(membership.id)}
                      >
                        {switchingId === membership.id ? 'Entering...' : 'Enter'}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="panel" aria-labelledby="account-heading">
          <div className="panel__heading">
            <h2 id="account-heading">Account</h2>
            <Pill tone={me?.twoFactorEnabled ? 'ok' : 'warn'}>
              {me?.twoFactorEnabled ? '2FA enabled' : '2FA off'}
            </Pill>
          </div>
          <dl className="info-list">
            <InfoRow label="Name">{user?.fullName}</InfoRow>
            <InfoRow label="Email">{user?.email ?? 'Not set'}</InfoRow>
            <InfoRow label="Phone">{user?.phone ?? 'Not set'}</InfoRow>
            <InfoRow label="Date of birth">
              {user?.dateOfBirth ?? 'Not set'}
              {user?.isMinor ? ' (under 18)' : ''}
            </InfoRow>
            <InfoRow label="Guardian consent">
              {user?.guardianConsentAt
                ? `Recorded ${formatDate(user.guardianConsentAt)}`
                : user?.guardianConsentRequired
                  ? 'Required before the account can be used'
                  : 'Not required'}
            </InfoRow>
          </dl>
          <div className="button-row">
            <Link className="button button--secondary button--small" to="/app/profile">
              Edit profile
            </Link>
            <Link className="button button--secondary button--small" to="/app/security">
              Security &amp; 2FA
            </Link>
          </div>
        </section>
      </div>

      {activeInstitutionId && activeMembership ? (
        <section className="panel" aria-labelledby="active-heading">
          <div className="panel__heading">
            <h2 id="active-heading">Active institution</h2>
            <Pill tone="ok">{activeMembership.plan}</Pill>
          </div>
          <div className="grid grid--three">
            <div className="stat">
              <span className="stat__label">Institution</span>
              <strong>{activeMembership.name}</strong>
              <span className="muted small">{activeMembership.slug}</span>
            </div>
            <div className="stat">
              <span className="stat__label">Your role</span>
              <strong>{activeMembership.role}</strong>
              <span className="muted small">{Object.keys(scopes).length} permissions granted</span>
            </div>
            <div className="stat">
              <span className="stat__label">Timezone</span>
              <strong>{activeMembership.timezone}</strong>
              <span className="muted small">
                {activeMembership.requireAdmin2fa ? 'Admin 2FA required' : '2FA optional'}
              </span>
            </div>
          </div>
          <div className="button-row">
            <Link className="button button--secondary button--small" to="/app/institution">
              Institution details
            </Link>
            {scopes['user:invite'] ? (
              <Link className="button button--secondary button--small" to="/app/members">
                View members
              </Link>
            ) : null}
            {me?.platformAdmin && !isImpersonating ? (
              <Link className="button button--secondary button--small" to="/app/operator">
                Start impersonation
              </Link>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="panel" aria-labelledby="create-heading">
        <div className="panel__heading">
          <h2 id="create-heading">Create an institution</h2>
        </div>
        <p className="muted">
          New institutions seed their roles, default branch and make you the owner.
        </p>
        <form className="form form--inline" onSubmit={(event) => void createInstitution(event)}>
          <label className="field">
            <span>Institution name</span>
            <input
              required
              minLength={2}
              value={institutionName}
              onChange={(event) => setInstitutionName(event.target.value)}
              placeholder="Dhaka Model Academy"
            />
          </label>
          <label className="field">
            <span>Timezone</span>
            <input
              required
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
              placeholder="Asia/Dhaka"
            />
          </label>
          <button className="button button--primary" type="submit" disabled={creating}>
            {creating ? 'Creating...' : 'Create institution'}
          </button>
        </form>
      </section>
    </div>
  )
}
