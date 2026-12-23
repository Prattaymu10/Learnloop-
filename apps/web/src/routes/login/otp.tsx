import { useEffect, useState, type FormEvent } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { AuthLayout } from '../../components/auth-layout'
import { ErrorBanner, LoadingScreen } from '../../components/feedback'
import { TwoFactorForm } from '../../components/two-factor-form'
import { errorMessage, rawRequest } from '../../lib/api'
import { isMinorDateOfBirth } from '../../lib/age'
import type { LoginOutcome, OtpRequestResponse } from '../../lib/types'

export const Route = createFileRoute('/login/otp')({ component: OtpLoginPage })

function OtpLoginPage() {
  const { status, establishSession } = useAuth()
  const navigate = useNavigate()
  const [step, setStep] = useState<'phone' | 'verify'>('phone')
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState<string | null>(null)
  const [fullName, setFullName] = useState('')
  const [dateOfBirth, setDateOfBirth] = useState('')
  const [guardianConsent, setGuardianConsent] = useState(false)
  const [challengeToken, setChallengeToken] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const isMinor = isMinorDateOfBirth(dateOfBirth)

  useEffect(() => {
    if (status === 'authenticated' && !challengeToken && step === 'phone') {
      void navigate({ to: '/app' })
    }
  }, [challengeToken, navigate, status, step])

  async function requestCode(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const result = await rawRequest<OtpRequestResponse>('/auth/otp/request', {
        method: 'POST',
        body: { phone: phone.trim() },
      })
      setDevCode(result.devCode ?? null)
      setStep('verify')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function verifyCode(event: FormEvent<HTMLFormElement>): Promise<void> {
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
      const outcome = await rawRequest<LoginOutcome>('/auth/otp/verify', {
        method: 'POST',
        body: {
          phone: phone.trim(),
          code: code.trim(),
          ...(fullName.trim() ? { fullName: fullName.trim() } : {}),
          ...(dateOfBirth ? { dateOfBirth } : {}),
          ...(isMinor ? { guardianConsent: true } : {}),
        },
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
              Back to code entry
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

  if (step === 'phone') {
    return (
      <AuthLayout
        title="Sign in with your phone"
        subtitle="We'll text you a 6-digit code that expires in 5 minutes."
        footer={
          <span>
            Use a password instead? <Link to="/login">Email sign-in</Link>
          </span>
        }
      >
        <form className="form" onSubmit={(event) => void requestCode(event)}>
          <ErrorBanner message={error} />
          <label className="field">
            <span>Phone number</span>
            <input
              type="tel"
              name="phone"
              autoComplete="tel"
              required
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="+8801712345678"
            />
          </label>
          <p className="form-hint">Use international E.164 format, e.g. +8801712345678.</p>
          <button className="button button--primary" type="submit" disabled={busy}>
            {busy ? 'Sending code...' : 'Send code'}
          </button>
        </form>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout
      title="Enter your code"
      subtitle={`Sent to ${phone}. The code is valid for 5 minutes.`}
      footer={
        <span>
          Wrong number?{' '}
          <button
            className="link-button"
            type="button"
            onClick={() => {
              setStep('phone')
              setError(null)
              setCode('')
            }}
          >
            Change number
          </button>
        </span>
      }
    >
      <form className="form" onSubmit={verifyCode}>
        <ErrorBanner message={error} />
        {devCode ? (
          <div className="alert alert--info">
            Development code: <code>{devCode}</code> (shown only when SMS delivery is stubbed)
          </div>
        ) : null}
        <label className="field">
          <span>6-digit code</span>
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            required
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="123456"
          />
        </label>

        <fieldset className="fieldset">
          <legend>First time with this phone? Complete your account</legend>
          <p className="form-hint">
            Existing accounts can leave these blank. New phone accounts need a name and date of
            birth.
          </p>
          <label className="field">
            <span>Full name</span>
            <input
              name="fullName"
              autoComplete="name"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              placeholder="Ayesha Rahman"
            />
          </label>
          <label className="field">
            <span>Date of birth</span>
            <input
              type="date"
              name="dateOfBirth"
              value={dateOfBirth}
              onChange={(event) => setDateOfBirth(event.target.value)}
            />
          </label>
          {isMinor ? (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={guardianConsent}
                onChange={(event) => setGuardianConsent(event.target.checked)}
              />
              <span>
                I am under 18 and my parent or guardian consents to this account being created.
              </span>
            </label>
          ) : null}
        </fieldset>

        <div className="form-actions">
          <button className="button button--primary" type="submit" disabled={busy}>
            {busy ? 'Verifying...' : 'Verify and continue'}
          </button>
          <button
            className="button button--ghost"
            type="button"
            disabled={busy}
            onClick={() => void requestCode()}
          >
            Resend code
          </button>
        </div>
      </form>
    </AuthLayout>
  )
}
