export const IMPERSONATION_STORAGE_KEY = 'learnloop.impersonation'

export interface StoredImpersonationSession {
  accessToken: string
  sessionId: string
  expiresAt: string
  reason: string
  impersonator: {
    id: string
    fullName: string | null
    email: string | null
  }
  impersonatedUser?: {
    id?: string
    fullName?: string | null
  }
  institution?: {
    id?: string
    name?: string | null
  }
}

function browserStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function loadImpersonationSession(): StoredImpersonationSession | null {
  const storage = browserStorage()
  if (!storage) return null
  const raw = storage.getItem(IMPERSONATION_STORAGE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredImpersonationSession>
    if (
      typeof parsed.accessToken !== 'string' ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.expiresAt))
    ) {
      storage.removeItem(IMPERSONATION_STORAGE_KEY)
      return null
    }
    return parsed as StoredImpersonationSession
  } catch {
    storage.removeItem(IMPERSONATION_STORAGE_KEY)
    return null
  }
}

function notifyChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event('learnloop:impersonation-changed'))
}

export function saveImpersonationSession(session: StoredImpersonationSession): void {
  browserStorage()?.setItem(IMPERSONATION_STORAGE_KEY, JSON.stringify(session))
  notifyChanged()
}

export function clearImpersonationSession(): void {
  browserStorage()?.removeItem(IMPERSONATION_STORAGE_KEY)
  notifyChanged()
}
