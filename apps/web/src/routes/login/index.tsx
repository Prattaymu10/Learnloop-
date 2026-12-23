import { useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { AuthLayout } from '../../components/auth-layout'
import { ErrorBanner, LoadingScreen } from '../../components/feedback'
import { TwoFactorForm } from '../../components/two-factor-form'
import { API_BASE, errorMessage, rawRequest, saveAccessToken } from '../../lib/api'
import type { LoginOutcome } from '../../lib/types'

export const Route = createFileRoute('/login/')({ component: LoginPage })

function LoginPage() {
  const { status, establishSession } = useAuth()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [challengeToken, setChallengeToken] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (status === 'authenticated' && !challengeToken) {
      void navigate({ to: '/app' })
    }
  }, [challengeToken, navigate, status])

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const outcome = await rawRequest<LoginOutcome>('/auth/login', {
        method: 'POST',
        body: { email: email.trim(), password },
      })
      if ('twoFactorRequired' in outcome) {
        setChallengeToken(outcome.challengeToken)
        return
      }
      await establishSession(outcome)
      await navigate({ to: '/app' })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (status === 'loading') return <LoadingScreen label="Checking your session..." />

  if (challengeToken) {
    return (
      <AuthLayout
        title="Two-factor verification"
        subtitle="Your account is protected with an authenticator app."
        footer={
          <span>
            Wrong account?{' '}
            <button className="link-button" type="button" onClick={() => setChallengeToken(null)}>
              Start over
            </button>
          </span>
        }
      >
        <TwoFactorForm
          challengeToken={challengeToken}
          onSuccess={async (session) => {
            await establishSession(session)
            await navigate({ to: '/app' })
          }}
          onCancel={() => setChallengeToken(null)}
        />
      </AuthLayout>
    )
  }

  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Sign in with your email and password to continue."
      footer={
        <div className="auth-links">
          <span>
            New to LearnLoop? <Link to="/signup">Create an account</Link>
          </span>
          <span>
            Prefer your phone? <Link to="/login/otp">Sign in with OTP</Link>
          </span>
        </div>
      }
    >
      <form className="form" onSubmit={handleSubmit}>
        <ErrorBanner message={error} />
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
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Your password"
          />
        </label>
        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? 'Signing in...' : 'Sign in'}
        </button>
        <div className="divider">
          <span>or</span>
        </div>
        <a
          className="button button--secondary"
          href={`${API_BASE}/auth/google`}
          onClick={() => saveAccessToken(null)}
        >
          Continue with Google
        </a>
        <p className="form-hint">
          Google sign-in is available when the deployment has Google OIDC configured.
        </p>
      </form>
    </AuthLayout>
  )
}
