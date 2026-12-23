import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import {
  ApiError,
  isApiError,
  loadAccessToken,
  rawRequest,
  saveAccessToken,
  type ApiRequestOptions,
} from '../lib/api'
import { clearImpersonationSession, loadImpersonationSession } from '../lib/impersonation'
import type { MeResponse, PublicUser } from '../lib/types'

export type AuthStatus = 'loading' | 'anonymous' | 'authenticated'

type RequestOptions = Omit<ApiRequestOptions, 'token'>

export interface AuthContextValue {
  status: AuthStatus
  user: PublicUser | null
  me: MeResponse | null
  /** Active bearer token (impersonation token while impersonating). */
  token: string | null
  isImpersonating: boolean
  /** Authenticated API call handling impersonation fallback and token refresh. */
  api: <T>(path: string, options?: RequestOptions) => Promise<T>
  establishSession: (session: { accessToken: string }) => Promise<void>
  reloadMe: () => Promise<void>
  logout: () => Promise<void>
  setUser: (user: PublicUser) => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

function activeImpersonationToken(): string | null {
  const stored = loadImpersonationSession()
  if (!stored) return null
  if (Number.isNaN(Date.parse(stored.expiresAt)) || Date.parse(stored.expiresAt) <= Date.now()) {
    clearImpersonationSession()
    return null
  }
  return stored.accessToken
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [user, setUserState] = useState<PublicUser | null>(null)
  const [me, setMeState] = useState<MeResponse | null>(null)
  const [token, setTokenState] = useState<string | null>(null)

  const tokenRef = useRef<string | null>(null)
  const refreshPromiseRef = useRef<Promise<string | null> | null>(null)

  const applyMe = useCallback((data: MeResponse) => {
    setUserState(data.user)
    setMeState(data)
    setStatus('authenticated')
  }, [])

  const clearAuth = useCallback(() => {
    tokenRef.current = null
    saveAccessToken(null)
    clearImpersonationSession()
    setTokenState(null)
    setUserState(null)
    setMeState(null)
    setStatus('anonymous')
  }, [])

  const fetchMe = useCallback(
    (accessToken: string) => rawRequest<MeResponse>('/auth/me', { token: accessToken }),
    [],
  )

  const refreshNormal = useCallback((): Promise<string | null> => {
    if (refreshPromiseRef.current) return refreshPromiseRef.current
    const pending = (async () => {
      try {
        const session = await rawRequest<{ accessToken: string }>('/auth/refresh', {
          method: 'POST',
        })
        tokenRef.current = session.accessToken
        saveAccessToken(session.accessToken)
        setTokenState(session.accessToken)
        return session.accessToken
      } catch {
        return null
      }
    })().finally(() => {
      refreshPromiseRef.current = null
    })
    refreshPromiseRef.current = pending
    return pending
  }, [])

  // Bootstrap: restore an impersonation token first, then a stored access
  // token, then fall back to rotating the httpOnly refresh cookie.
  useEffect(() => {
    let cancelled = false

    async function bootstrap(): Promise<void> {
      const impersonationToken = activeImpersonationToken()
      if (impersonationToken) {
        try {
          const data = await fetchMe(impersonationToken)
          if (cancelled) return
          tokenRef.current = impersonationToken
          setTokenState(impersonationToken)
          applyMe(data)
          return
        } catch {
          clearImpersonationSession()
        }
      }

      const stored = loadAccessToken()
      if (stored) {
        try {
          const data = await fetchMe(stored)
          if (cancelled) return
          tokenRef.current = stored
          setTokenState(stored)
          applyMe(data)
          return
        } catch {
          // Expired or revoked access token; try the refresh cookie next.
        }
      }

      const refreshed = await refreshNormal()
      if (refreshed) {
        try {
          const data = await fetchMe(refreshed)
          if (cancelled) return
          tokenRef.current = refreshed
          setTokenState(refreshed)
          applyMe(data)
          return
        } catch {
          // Fall through to anonymous.
        }
      }

      if (cancelled) return
      tokenRef.current = null
      saveAccessToken(null)
      clearImpersonationSession()
      setTokenState(null)
      setUserState(null)
      setMeState(null)
      setStatus('anonymous')
    }

    void bootstrap()
    return () => {
      cancelled = true
    }
  }, [applyMe, fetchMe, refreshNormal])

  const establishSession = useCallback(
    async (session: { accessToken: string }) => {
      clearImpersonationSession()
      tokenRef.current = session.accessToken
      saveAccessToken(session.accessToken)
      setTokenState(session.accessToken)
      const data = await fetchMe(session.accessToken)
      applyMe(data)
    },
    [applyMe, fetchMe],
  )

  const reloadMe = useCallback(async () => {
    const access =
      activeImpersonationToken() ?? tokenRef.current ?? loadAccessToken()
    if (!access) return
    const data = await fetchMe(access)
    applyMe(data)
  }, [applyMe, fetchMe])

  const logout = useCallback(async () => {
    try {
      await rawRequest('/auth/logout', { method: 'POST' })
    } catch {
      // Even when the API is unreachable, clear the local session.
    } finally {
      clearAuth()
    }
  }, [clearAuth])

  const setUser = useCallback((updated: PublicUser) => {
    setUserState(updated)
    setMeState((current) => (current ? { ...current, user: updated } : current))
  }, [])

  const api = useCallback(
    async <T,>(path: string, options: RequestOptions = {}): Promise<T> => {
      const impersonationToken = activeImpersonationToken()
      let access = impersonationToken ?? tokenRef.current ?? loadAccessToken()
      if (!access) {
        access = await refreshNormal()
      }
      if (!access) {
        clearAuth()
        throw new ApiError(401, 'Unauthorized', 'You are not signed in.')
      }

      try {
        return await rawRequest<T>(path, { ...options, token: access })
      } catch (error) {
        if (!isApiError(error) || error.status !== 401) throw error

        if (impersonationToken) {
          // The impersonation session ended or expired server-side. Drop it
          // and continue with the underlying platform admin session.
          clearImpersonationSession()
          let adminToken = await refreshNormal()
          adminToken = adminToken ?? tokenRef.current ?? loadAccessToken()
          if (!adminToken) {
            clearAuth()
            throw error
          }
          try {
            const data = await fetchMe(adminToken)
            applyMe(data)
            return await rawRequest<T>(path, { ...options, token: adminToken })
          } catch (fallbackError) {
            if (isApiError(fallbackError) && fallbackError.status === 401) clearAuth()
            throw fallbackError
          }
        }

        const refreshed = await refreshNormal()
        if (!refreshed) {
          clearAuth()
          throw error
        }
        try {
          return await rawRequest<T>(path, { ...options, token: refreshed })
        } catch (retryError) {
          if (isApiError(retryError) && retryError.status === 401) clearAuth()
          throw retryError
        }
      }
    },
    [applyMe, clearAuth, fetchMe, refreshNormal],
  )

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      me,
      token,
      isImpersonating: Boolean(me?.impersonation),
      api,
      establishSession,
      reloadMe,
      logout,
      setUser,
    }),
    [api, establishSession, logout, me, reloadMe, setUser, status, token, user],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>')
  return context
}
