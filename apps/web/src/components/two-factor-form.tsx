import { useState, type FormEvent } from 'react'

import { errorMessage, rawRequest } from '../lib/api'
import { ErrorBanner } from './feedback'

interface TwoFactorFormProps {
  challengeToken: string
  onSuccess: (session: { accessToken: string }) => Promise<void> | void
  onCancel?: () => void
}

/** Second login step: verify a TOTP code against a short-lived 2FA challenge. */
export function TwoFactorForm({ challengeToken, onSuccess, onCancel }: TwoFactorFormProps) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const session = await rawRequest<{ accessToken: string }>('/auth/2fa/verify', {
        method: 'POST',
        body: { challengeToken, code: code.trim() },
      })
      await onSuccess(session)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="form" onSubmit={handleSubmit}>
      <div className="form-heading">
        <h2>Two-factor verification</h2>
        <p>Enter the 6-digit code from your authenticator app.</p>
      </div>
      <ErrorBanner message={error} />
      <label className="field">
        <span>Authenticator code</span>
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
      <div className="form-actions">
        <button className="button button--primary" type="submit" disabled={busy || code.length !== 6}>
          {busy ? 'Verifying...' : 'Verify and sign in'}
        </button>
        {onCancel ? (
          <button className="button button--ghost" type="button" onClick={onCancel} disabled={busy}>
            Back
          </button>
        ) : null}
      </div>
    </form>
  )
}
