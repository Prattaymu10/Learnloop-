import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from '@tanstack/react-router'

import { errorMessage } from '../lib/api'
import { buildNavigation } from '../lib/navigation'
import type { MyInstitution, SwitchInstitutionResponse } from '../lib/types'
import { useAuth } from './auth-provider'
import { ErrorBanner, Pill } from './feedback'

/**
 * Authenticated application frame: role-aware navigation, institution switcher
 * and account actions. Navigation is derived from the token's role/scopes so
 * each user sees only the modules their permissions unlock.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { me, user, api, establishSession, logout, isImpersonating } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const [memberships, setMemberships] = useState<MyInstitution[]>([])
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)

  const activeInstitutionId = me?.claims.institutionId ?? null
  const activeInstitutionName = memberships.find((item) => item.id === activeInstitutionId)?.name

  const loadMemberships = useCallback(async () => {
    try {
      const data = await api<{ institutions: MyInstitution[] }>('/institutions')
      setMemberships(data.institutions ?? [])
    } catch {
      setMemberships([])
    }
  }, [api])

  useEffect(() => {
    if (isImpersonating) return
    void loadMemberships()
  }, [isImpersonating, loadMemberships, me?.user.id])

  async function handleSwitch(value: string): Promise<void> {
    if (!value || value === activeInstitutionId || switching) return
    setSwitching(true)
    setSwitchError(null)
    try {
      const result = await api<SwitchInstitutionResponse>('/auth/switch-institution', {
        method: 'POST',
        body: { institutionId: value },
      })
      await establishSession({ accessToken: result.accessToken })
      await loadMemberships()
      await navigate({ to: '/app' })
    } catch (error) {
      setSwitchError(errorMessage(error))
    } finally {
      setSwitching(false)
    }
  }

  async function handleLogout(): Promise<void> {
    await logout()
    await navigate({ to: '/login' })
  }

  const navigation = buildNavigation({
    role: me?.claims.role ?? null,
    scopes: me?.claims.scopes ?? {},
    institutionId: activeInstitutionId,
    platformAdmin: Boolean(me?.platformAdmin),
    isImpersonating,
  })

  const isActive = (to: string): boolean =>
    to === '/app' ? location.pathname === '/app' || location.pathname === '/app/' : location.pathname.startsWith(to)

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <Link to="/app" className="brand">
          <span className="brand-mark" aria-hidden="true">
            LL
          </span>
          <span>LearnLoop</span>
        </Link>

        <div className="role-card">
          <span className="role-card__label">Signed in as</span>
          <strong>{navigation.roleName}</strong>
          <p>{navigation.roleDescription}</p>
        </div>

        <nav className="app-nav" aria-label="Primary navigation">
          <div className="app-nav__group">
            <span className="app-nav__heading">Workspace</span>
            {navigation.primary.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className={`app-nav__link${isActive(item.to) ? ' app-nav__link--active' : ''}`}
              >
                {item.label}
              </Link>
            ))}
          </div>

          {navigation.operator ? (
            <div className="app-nav__group">
              <span className="app-nav__heading">Platform operator</span>
              <Link
                to={navigation.operator.to}
                className={`app-nav__link${isActive(navigation.operator.to) ? ' app-nav__link--active' : ''}`}
              >
                {navigation.operator.label}
              </Link>
            </div>
          ) : null}

          {navigation.upcoming.length > 0 ? (
            <div className="app-nav__group">
              <span className="app-nav__heading">Coming in later phases</span>
              <ul className="app-nav__upcoming">
                {navigation.upcoming.map((module) => (
                  <li key={module.label} title={module.detail}>
                    <span>{module.label}</span>
                    <span className="app-nav__phase">{module.phase}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </nav>
      </aside>

      <div className="app-main">
        <header className="app-topbar">
          <div className="institution-switcher">
            <label htmlFor="institution-switcher">Institution</label>
            <select
              id="institution-switcher"
              value={activeInstitutionId ?? ''}
              disabled={switching || isImpersonating || memberships.length === 0}
              onChange={(event) => void handleSwitch(event.target.value)}
            >
              <option value="">
                {memberships.length === 0
                  ? 'No memberships yet'
                  : activeInstitutionId
                    ? activeInstitutionName ?? 'Active institution'
                    : 'Select an institution'}
              </option>
              {memberships.map((membership) => (
                <option
                  key={membership.id}
                  value={membership.id}
                  disabled={membership.status !== 'active'}
                >
                  {membership.name} - {membership.role}
                  {membership.status !== 'active' ? ` (${membership.status})` : ''}
                </option>
              ))}
            </select>
            {isImpersonating ? <span className="topbar-note">Locked during impersonation</span> : null}
          </div>

          <div className="account-chip">
            <div className="account-chip__identity">
              <strong>{user?.fullName}</strong>
              <span>{user?.email ?? user?.phone ?? user?.id}</span>
            </div>
            {me?.claims.role ? <Pill tone="accent">{me.claims.role}</Pill> : null}
            {isImpersonating ? <Pill tone="warn">Impersonating</Pill> : null}
            <button className="button button--ghost button--small" type="button" onClick={() => void handleLogout()}>
              Sign out
            </button>
          </div>
        </header>

        {switchError ? (
          <div className="app-content__notice">
            <ErrorBanner message={switchError} />
          </div>
        ) : null}

        <main className="app-content">{children}</main>
      </div>
    </div>
  )
}
