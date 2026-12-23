import { useEffect, useState, type FormEvent } from 'react'
import { createFileRoute } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, InfoRow, Pill, SuccessBanner, formatDate } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'
import { isMinorDateOfBirth } from '../../lib/age'
import type { PublicUser } from '../../lib/types'

export const Route = createFileRoute('/app/profile')({ component: ProfilePage })

function ProfilePage() {
  return (
    <Protected>
      <Profile />
    </Protected>
  )
}

function Profile() {
  const { user, api, setUser } = useAuth()
  const [fullName, setFullName] = useState(user?.fullName ?? '')
  const [dateOfBirth, setDateOfBirth] = useState(user?.dateOfBirth ?? '')
  const [guardianConsent, setGuardianConsent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!user) return
    setFullName(user.fullName)
    setDateOfBirth(user.dateOfBirth ?? '')
  }, [user?.id])

  const isMinor = isMinorDateOfBirth(dateOfBirth)
  const consentRecorded = Boolean(user?.guardianConsentAt)
  const consentNeeded = isMinor && !consentRecorded

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    if (consentNeeded && !guardianConsent) {
      setError(
        'A parent or guardian must provide consent before an under-18 date of birth can be saved.',
      )
      return
    }
    setBusy(true)
    try {
      const result = await api<{ user: PublicUser; profileComplete: boolean }>('/auth/me', {
        method: 'PATCH',
        body: {
          fullName: fullName.trim(),
          ...(dateOfBirth ? { dateOfBirth } : {}),
          ...(consentNeeded ? { guardianConsent: true } : {}),
        },
      })
      setUser(result.user)
      setGuardianConsent(false)
      setNotice('Profile saved.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Profile</p>
          <h1>Your profile</h1>
          <p className="section-note">
            Date of birth is required for every account; under-18 accounts also need guardian
            consent before they can sign in.
          </p>
        </div>
        <Pill tone={user?.profileComplete ? 'ok' : 'warn'}>
          {user?.profileComplete ? 'Profile complete' : 'Profile incomplete'}
        </Pill>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      <div className="grid grid--two">
        <section className="panel" aria-labelledby="profile-status-heading">
          <div className="panel__heading">
            <h2 id="profile-status-heading">Status</h2>
          </div>
          <dl className="info-list">
            <InfoRow label="Email">{user?.email ?? 'Not set'}</InfoRow>
            <InfoRow label="Phone">{user?.phone ?? 'Not set'}</InfoRow>
            <InfoRow label="Date of birth">{user?.dateOfBirth ?? 'Not set'}</InfoRow>
            <InfoRow label="Age group">
              {user?.dateOfBirth ? (user.isMinor ? 'Under 18' : 'Adult') : 'Unknown'}
            </InfoRow>
            <InfoRow label="Guardian consent">
              {user?.guardianConsentAt
                ? `Recorded ${formatDate(user.guardianConsentAt)}`
                : user?.guardianConsentRequired
                  ? 'Required'
                  : user?.isMinor
                    ? 'Provided'
                    : 'Not required'}
            </InfoRow>
          </dl>
        </section>

        <section className="panel" aria-labelledby="profile-edit-heading">
          <div className="panel__heading">
            <h2 id="profile-edit-heading">Edit profile</h2>
          </div>
          <form className="form" onSubmit={(event) => void handleSubmit(event)}>
            <label className="field">
              <span>Full name</span>
              <input
                required
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
              />
            </label>
            <label className="field">
              <span>Date of birth</span>
              <input
                type="date"
                required
                value={dateOfBirth}
                onChange={(event) => setDateOfBirth(event.target.value)}
              />
            </label>
            {consentNeeded ? (
              <div className="consent-box">
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={guardianConsent}
                    onChange={(event) => setGuardianConsent(event.target.checked)}
                  />
                  <span>
                    I am under 18 and my parent or guardian consents to this account being used on
                    LearnLoop.
                  </span>
                </label>
              </div>
            ) : null}
            {consentRecorded ? (
              <p className="form-hint">
                Guardian consent was recorded on {formatDate(user?.guardianConsentAt)}.
              </p>
            ) : null}
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? 'Saving...' : 'Save profile'}
            </button>
          </form>
        </section>
      </div>
    </div>
  )
}
