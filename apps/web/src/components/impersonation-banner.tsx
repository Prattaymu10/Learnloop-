import { useCallback, useEffect, useState } from 'react'

import {
  clearImpersonationSession,
  loadImpersonationSession,
  type StoredImpersonationSession,
} from '../lib/impersonation'

function remainingSeconds(expiresAt: string, now: number): number {
  const diff = Date.parse(expiresAt) - now
  return diff > 0 ? Math.ceil(diff / 1000) : 0
}

function formatCountdown(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/**
 * Persistent impersonation banner (FR-1.11). Reads the active impersonation
 * session saved when a platform super admin starts a session, shows both the
 * operator and the impersonated user, counts down the 30-minute expiry and
 * ends the session server-side before clearing local state.
 */
export function ImpersonationBanner() {
  const [session, setSession] = useState<StoredImpersonationSession | null>(null)
  const [now, setNow] = useState<number>(() => Date.now())
  const [ending, setEnding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setSession(loadImpersonationSession())
    const onStorage = () => setSession(loadImpersonationSession())
    window.addEventListener('storage', onStorage)
    window.addEventListener('learnloop:impersonation-changed', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('learnloop:impersonation-changed', onStorage)
    }
  }, [])

  useEffect(() => {
    if (!session) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [session])

  const expiresAt = session?.expiresAt ?? null
  const remaining = expiresAt ? remainingSeconds(expiresAt, now) : 0

  useEffect(() => {
    if (session && remaining === 0) {
      clearImpersonationSession()
      setSession(null)
    }
  }, [session, remaining])

  const endSession = useCallback(async () => {
    if (!session || ending) return
    setEnding(true)
    setError(null)
    try {
      const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000/api/v1'
      await fetch(`${apiUrl}/operator/impersonate/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${session.accessToken}`,
        },
        credentials: 'include',
        body: JSON.stringify({}),
      })
    } catch {
      // Even if the network call fails the local token is discarded; the
      // server-side session still expires after 30 minutes at the latest.
      setError('Could not reach the server; local impersonation was cleared.')
    } finally {
      clearImpersonationSession()
      setSession(null)
      setEnding(false)
      window.location.assign('/app')
    }
  }, [ending, session])

  if (!session) return null

  const operator =
    session.impersonator.fullName || session.impersonator.email || session.impersonator.id
  const target =
    session.impersonatedUser?.fullName || session.impersonatedUser?.id || 'user'
  const institution = session.institution?.name ? ` at ${session.institution.name}` : ''

  return (
    <div className="impersonation-banner" role="status" aria-live="polite">
      <span className="impersonation-banner__dot" aria-hidden="true" />
      <span className="impersonation-banner__text">
        <strong>Support mode:</strong> you are impersonating <strong>{target}</strong>
        {institution} as <strong>{operator}</strong>
        <span className="impersonation-banner__reason"> - reason: {session.reason}</span>
      </span>
      <span className="impersonation-banner__countdown" title="Impersonation session expiry">
        {formatCountdown(remaining)}
      </span>
      <button
        type="button"
        className="impersonation-banner__exit"
        onClick={endSession}
        disabled={ending}
      >
        {ending ? 'Ending...' : 'Exit impersonation'}
      </button>
      {error ? <span className="impersonation-banner__error">{error}</span> : null}
    </div>
  )
}
