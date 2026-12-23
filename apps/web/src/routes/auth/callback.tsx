import { useEffect } from 'react'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'

import { useAuth } from '../../components/auth-provider'
import { AuthLayout } from '../../components/auth-layout'
import { LoadingScreen } from '../../components/feedback'

export const Route = createFileRoute('/auth/callback')({ component: AuthCallbackPage })

/**
 * Google OIDC callback landing page. The API has already set the httpOnly
 * refresh cookie and redirected here; AuthProvider rotates it on boot and
 * populates the session, so this page only waits for that outcome.
 */
function AuthCallbackPage() {
  const { status } = useAuth()
  const navigate = useNavigate()

  useEffect(() => {
    if (status === 'authenticated') {
      void navigate({ to: '/app' })
    }
  }, [navigate, status])

  if (status === 'loading' || status === 'authenticated') {
    return <LoadingScreen label="Completing sign in..." />
  }

  return (
    <AuthLayout
      title="Sign in was not completed"
      subtitle="The Google sign-in session is missing or has expired."
      footer={
        <span>
          <Link to="/login">Back to sign in</Link>
        </span>
      }
    >
      <div className="alert alert--error" role="alert">
        We could not establish a session. Please try signing in again.
      </div>
    </AuthLayout>
  )
}
