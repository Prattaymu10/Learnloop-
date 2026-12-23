import { useEffect, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'

import { useAuth } from './auth-provider'
import { AppShell } from './app-shell'
import { LoadingScreen } from './feedback'

/** Client-side route guard for authenticated pages. */
export function Protected({ children }: { children: ReactNode }) {
  const { status } = useAuth()
  const navigate = useNavigate()

  useEffect(() => {
    if (status === 'anonymous') {
      void navigate({ to: '/login' })
    }
  }, [navigate, status])

  if (status === 'loading') return <LoadingScreen label="Checking your session..." />
  if (status === 'anonymous') return <LoadingScreen label="Redirecting to sign in..." />

  return <AppShell>{children}</AppShell>
}
