import { useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../components/auth-provider'
import { AuthLayout } from '../components/auth-layout'
import { ErrorBanner, LoadingScreen } from '../components/feedback'
import { errorMessage, rawRequest } from '../lib/api'
import { isMinorDateOfBirth } from '../lib/age'
import type { SessionResponse } from '../lib/types'

export const Route = createFileRoute('/signup')({ component: SignupPage })

function SignupPage() {
  const { status, establishSession } = useAuth()
  const navigate = useNavigate()
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [phone, setPhone] = useState('')
  const [dateOfBirth, setDateOfBirth] = useState('')
  const [guardianConsent, setGuardianConsent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const isMinor = isMinorDateOfBirth(dateOfBirth)

  useEffect(() => {
    if (status === 'authenticated') void navigate({ to: '/app' })
  }, [navigate, status])

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    if (isMinor && !guardianConsent) {
      setError(
        'A parent or guardian must provide consent before an under-18 account can be created.',
      )
      return
    }
    setBusy(true)
    try {
      const session = await rawRequest<SessionResponse>('/auth/signup', {
        method: 'POST',
        body: {
          fullName: fullName.trim(),
          email: email.trim(),
          password,
          ...(phone.trim() ? { phone: phone.trim() } : {}),
          dateOfBirth,
          ...(isMinor ? { guardianConsent: true } : {}),
        },
      })
      await establishSession(session)
      await navigate({ to: '/app' })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (status === 'loading') return <LoadingScreen label="Checking your session..." />

  return (
    <AuthLayout
      title="Create your account"
      subtitle="Start with your details — you can join or create an institution next."
      footer={
        <span>
          Already have an account? <Link to="/login">Sign in</Link>
        </span>
      }
    >
      <form className="form" onSubmit={handleSubmit}>
        <ErrorBanner message={error} />
        <label className="field">
          <span>Full name</span>
          <input
            name="fullName"
            autoComplete="name"
            required
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
            placeholder="Ayesha Rahman"
          />
        </label>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            minLength={8}
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="At least 8 characters"
          />
        </label>
        <label className="field">
          <span>Phone (optional)</span>
          <input
            type="tel"
            name="phone"
            autoComplete="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            placeholder="+8801712345678"
          />
        </label>
        <label className="field">
          <span>Date of birth</span>
          <input
            type="date"
            name="dateOfBirth"
            autoComplete="bday"
            required
            value={dateOfBirth}
            onChange={(event) => setDateOfBirth(event.target.value)}
          />
        </label>

        {isMinor ? (
          <div className="consent-box">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={guardianConsent}
                onChange={(event) => setGuardianConsent(event.target.checked)}
              />
              <span>
                I am under 18 and my parent or guardian consents to this account being created
                and used on LearnLoop.
              </span>
            </label>
            <p className="form-hint">
              Accounts for under-18s cannot be created or used without guardian consent.
            </p>
          </div>
        ) : null}

        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? 'Creating account...' : 'Create account'}
        </button>
      </form>
    </AuthLayout>
  )
}
