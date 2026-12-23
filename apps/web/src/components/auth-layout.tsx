import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'

interface AuthLayoutProps {
  title: string
  subtitle: string
  children: ReactNode
  footer?: ReactNode
}

/** Split-screen frame shared by login, signup, OTP and callback pages. */
export function AuthLayout({ title, subtitle, children, footer }: AuthLayoutProps) {
  return (
    <div className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true">
            LL
          </span>
          <span>LearnLoop</span>
        </Link>
        <div className="form-heading">
          <h1 id="auth-title">{title}</h1>
          <p>{subtitle}</p>
        </div>
        {children}
        {footer ? <div className="auth-footer">{footer}</div> : null}
      </section>

      <aside className="auth-aside" aria-hidden="true">
        <p className="eyebrow">Learning &amp; assessment platform</p>
        <h2>One workspace for your whole teaching cycle</h2>
        <ul>
          <li>Email, phone OTP, Google and two-factor sign-in</li>
          <li>Multi-institution access with role-aware navigation</li>
          <li>Guardian consent and privacy-first AI payloads</li>
          <li>Audited support access with a visible 30-minute banner</li>
        </ul>
      </aside>
    </div>
  )
}
