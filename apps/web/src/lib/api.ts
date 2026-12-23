export const API_BASE =
  (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:4000/api/v1'

export const ACCESS_TOKEN_KEY = 'learnloop.accessToken'

export interface ProblemFieldError {
  path: string
  message: string
}

/** RFC 9457 problem details surfaced as a typed error. */
export class ApiError extends Error {
  readonly status: number
  readonly title: string
  readonly detail: string
  readonly code?: string
  readonly errors?: ProblemFieldError[]
  readonly retryAfterSeconds?: number

  constructor(
    status: number,
    title: string,
    detail: string,
    extra: { code?: string; errors?: ProblemFieldError[]; retryAfterSeconds?: number } = {},
  ) {
    super(detail || title)
    this.name = 'ApiError'
    this.status = status
    this.title = title
    this.detail = detail
    this.code = extra.code
    this.errors = extra.errors
    this.retryAfterSeconds = extra.retryAfterSeconds
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429 && error.retryAfterSeconds) {
      return `${error.detail} Try again in ${error.retryAfterSeconds} seconds.`
    }
    if (error.errors && error.errors.length > 0) {
      return error.errors.map((item) => item.message).join('; ')
    }
    return error.detail || error.title
  }
  if (error instanceof Error) return error.message
  return 'Something went wrong. Please try again.'
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  token?: string
  headers?: Record<string, string>
}

/** Low-level fetch against the API with problem+json parsing. */
export async function rawRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.token) headers.authorization = `Bearer ${options.token}`

  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      credentials: 'include',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
  } catch {
    throw new ApiError(
      0,
      'Network error',
      'Could not reach the LearnLoop API. Make sure the API server is running and try again.',
    )
  }

  if (response.status === 204) return undefined as T

  const text = await response.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }

  if (!response.ok) {
    const problem =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    const title =
      typeof problem.title === 'string'
        ? problem.title
        : response.status === 429
          ? 'Too Many Requests'
          : 'Request failed'
    const detail =
      typeof problem.detail === 'string'
        ? problem.detail
        : typeof parsed === 'string' && parsed
          ? parsed
          : title
    throw new ApiError(response.status, title, detail, {
      code: typeof problem.code === 'string' ? problem.code : undefined,
      errors: Array.isArray(problem.errors)
        ? (problem.errors as ProblemFieldError[])
        : undefined,
      retryAfterSeconds:
        typeof problem.retryAfterSeconds === 'number'
          ? problem.retryAfterSeconds
          : undefined,
    })
  }

  return parsed as T
}

export function loadAccessToken(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage.getItem(ACCESS_TOKEN_KEY)
  } catch {
    return null
  }
}

export function saveAccessToken(token: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (token) window.sessionStorage.setItem(ACCESS_TOKEN_KEY, token)
    else window.sessionStorage.removeItem(ACCESS_TOKEN_KEY)
  } catch {
    // Storage may be unavailable (private mode); keep the token in memory only.
  }
}
