import { useState, type FormEvent } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { ErrorBanner, Pill, SuccessBanner } from '../../components/feedback'
import { Protected } from '../../components/protected'
import { errorMessage } from '../../lib/api'

export const Route = createFileRoute('/app/security')({ component: SecurityPage })

function SecurityPage() {
  return (
    <Protected>
      <Security />
    </Protected>
  )
}

interface TotpSetup {
  secret: string
  otpauthUrl: string
}

function Security() {
  const { me, user, api, reloadMe, logout, isImpersonating } = useAuth()
  const navigate = useNavigate()
  const [setup, setSetup] = useState<TotpSetup | null>(null)
  const [enableCode, setEnableCode] = useState('')
  const [disableCode, setDisableCode] = useState('')
  const [disablePassword, setDisablePassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const enabled = Boolean(me?.twoFactorEnabled)

  async function startSetup(): Promise<void> {
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      const result = await api<TotpSetup>('/auth/2fa/setup', { method: 'POST' })
      setSetup(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleEnable(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      await api('/auth/2fa/enable', {
        method: 'POST',
        body: { code: enableCode.trim() },
      })
      await reloadMe()
      setSetup(null)
      setEnableCode('')
      setNotice('Two-factor authentication is now enabled.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDisable(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      await api('/auth/2fa/disable', {
        method: 'POST',
        body: {
          code: disableCode.trim(),
          ...(disablePassword ? { password: disablePassword } : {}),
        },
      })
      await reloadMe()
      setDisableCode('')
      setDisablePassword('')
      setNotice('Two-factor authentication has been disabled.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSignOut(): Promise<void> {
    await logout()
    await navigate({ to: '/login' })
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Security</p>
          <h1>Two-factor authentication</h1>
          <p className="section-note">
            Add a 6-digit authenticator code as a second step when you sign in.
          </p>
        </div>
        <Pill tone={enabled ? 'ok' : 'warn'}>{enabled ? '2FA enabled' : '2FA off'}</Pill>
      </div>

      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />

      {isImpersonating ? (
        <div className="alert alert--warning" role="status">
          2FA settings cannot be changed during an impersonation session. Exit support mode from
          the banner first.
        </div>
      ) : null}

      <div className="grid grid--two">
        <section className="panel" aria-labelledby="status-heading">
          <div className="panel__heading">
            <h2 id="status-heading">Account security</h2>
          </div>
          <p className="muted">
            Signed in as <strong>{user?.fullName}</strong> ({user?.email ?? user?.phone ?? user?.id}).
          </p>
          <p className="muted">
            {enabled
              ? 'Every password or phone sign-in on this account will ask for an authenticator code.'
              : 'Protect your account by enrolling an authenticator app such as Aegis, 1Password or Google Authenticator.'}
          </p>
          <div className="button-row">
            <button
              className="button button--secondary"
              type="button"
              onClick={() => void handleSignOut()}
            >
              Sign out on this device
            </button>
          </div>
        </section>

        <section className="panel" aria-labelledby="setup-heading">
          <div className="panel__heading">
            <h2 id="setup-heading">{enabled ? 'Disable 2FA' : 'Enable 2FA'}</h2>
          </div>

          {isImpersonating ? (
            <p className="muted">Available on your own account after exiting impersonation.</p>
          ) : enabled ? (
            <form className="form" onSubmit={(event) => void handleDisable(event)}>
              <label className="field">
                <span>Authenticator code</span>
                <input
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  value={disableCode}
                  onChange={(event) => setDisableCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                />
              </label>
              <label className="field">
                <span>Password (if your account has one)</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={disablePassword}
                  onChange={(event) => setDisablePassword(event.target.value)}
                  placeholder="Required for password accounts"
                />
              </label>
              <button className="button button--danger" type="submit" disabled={busy || disableCode.length !== 6}>
                {busy ? 'Working...' : 'Disable 2FA'}
              </button>
            </form>
          ) : setup ? (
            <div className="form">
              <div className="alert alert--info">
                <p>
                  Add this secret to your authenticator app, then enter the code it shows to
                  confirm enrollment.
                </p>
                <p>
                  Secret: <code className="secret-code">{setup.secret}</code>
                </p>
                <p>
                  <a href={setup.otpauthUrl}>Open in authenticator app</a>
                </p>
              </div>
              <form className="form" onSubmit={(event) => void handleEnable(event)}>
                <label className="field">
                  <span>Authenticator code</span>
                  <input
                    inputMode="numeric"
                    pattern="\d{6}"
                    maxLength={6}
                    required
                    value={enableCode}
                    onChange={(event) => setEnableCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="123456"
                  />
                </label>
                <div className="form-actions">
                  <button className="button button--primary" type="submit" disabled={busy || enableCode.length !== 6}>
                    {busy ? 'Enabling...' : 'Confirm and enable'}
                  </button>
                  <button
                    className="button button--ghost"
                    type="button"
                    onClick={() => {
                      setSetup(null)
                      setEnableCode('')
                    }}
                    disabled={busy}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <div className="form">
              <p className="muted">
                We will generate a TOTP secret that you scan or paste into your authenticator app.
                It only activates after you confirm a valid code.
              </p>
              <button
                className="button button--primary"
                type="button"
                disabled={busy}
                onClick={() => void startSetup()}
              >
                {busy ? 'Preparing...' : 'Start 2FA setup'}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
