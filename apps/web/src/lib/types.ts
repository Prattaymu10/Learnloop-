export interface PublicUser {
  id: string
  fullName: string
  email: string | null
  phone: string | null
  dateOfBirth: string | null
  guardianConsentAt: string | null
  isMinor: boolean
  guardianConsentRequired: boolean
  profileComplete: boolean
}

export interface MeClaims {
  institutionId: string | null
  role: string | null
  scopes: Record<string, string>
  impersonator: { sub: string } | null
  impersonationSessionId: string | null
}

export interface MeImpersonation {
  sessionId: string
  reason: string | null
  startedAt: string | null
  expiresAt: string | null
  impersonator: { id: string; fullName: string | null; email: string | null }
}

export interface MeResponse {
  user: PublicUser
  twoFactorEnabled: boolean
  platformAdmin: boolean
  claims: MeClaims
  impersonation: MeImpersonation | null
}

export interface SessionResponse {
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
  user: PublicUser
  institution: {
    id: string
    name: string
    slug: string
    role: string
  } | null
}

export interface TwoFactorChallenge {
  twoFactorRequired: true
  challengeToken: string
}

export type LoginOutcome = SessionResponse | TwoFactorChallenge

export interface MyInstitution {
  id: string
  name: string
  slug: string
  timezone: string
  plan: string
  requireAdmin2fa: boolean
  role: string
  status: string
  branchScope: string[] | null
}

export interface InstitutionMember {
  membershipId: string
  userId: string
  fullName: string
  email: string | null
  phone: string | null
  role: string
  status: string
  branchScope: string[] | null
  createdAt: string
}

export interface InstitutionBranch {
  id: string
  name: string
  code: string
  createdAt: string
}

export interface CurrentInstitutionResponse {
  institution: {
    id: string
    name: string
    slug: string
    timezone: string
    plan: string
    requireAdmin2fa: boolean
    storageQuotaBytes: string | number | null
    createdAt: string
  }
  branches: InstitutionBranch[]
}

export interface SwitchInstitutionResponse {
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
  institution: {
    id: string
    name: string
    slug: string
    timezone: string
    plan: string
    requireAdmin2fa: boolean
  }
  role: string
  scopes: Record<string, string>
}

export interface ImpersonationStartResponse {
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
  expiresAt: string
  sessionId: string
  impersonation: {
    sessionId: string
    reason: string
    startedAt: string
    expiresAt: string
    impersonator: { id: string; fullName: string; email: string | null }
    impersonatedUser: PublicUser
  }
  institution: { id: string; name: string; slug: string; timezone: string }
  role: string
  scopes: Record<string, string>
}

export interface OtpRequestResponse {
  expiresInSeconds: number
  /** Only present outside production while no SMS gateway is configured. */
  devCode?: string
}
