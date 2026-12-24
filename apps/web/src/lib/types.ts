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

// --- Phase 2: courses, sections, storage & materials -------------------------

export interface AcademicSession {
  id: string
  name: string
  startsOn: string
  endsOn: string
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface Course {
  id: string
  code: string
  title: string
  description: string | null
  createdAt: string
  updatedAt: string
}

export interface SectionSummary {
  id: string
  name: string
  courseId: string
  courseCode: string
  courseTitle: string
  academicSessionId: string
  academicSessionName: string
  branchId: string | null
  branchName: string | null
  capacity: number | null
  createdAt: string
}

export interface SectionDetail {
  id: string
  name: string
  courseId: string
  courseCode: string
  courseTitle: string
  academicSessionId: string
  academicSessionName: string
  branchId: string | null
  branchName: string | null
  capacity: number | null
}

export interface SectionStaffMember {
  id: string
  userId: string
  fullName: string
  email: string | null
  phone: string | null
  role: 'teacher' | 'ta'
  createdAt: string
}

export interface SectionEnrollment {
  id: string
  sectionId: string
  studentUserId: string
  fullName: string
  email: string | null
  phone: string | null
  rollNumber: string | null
  status: 'active' | 'withdrawn' | 'completed'
  enrolledAt: string
}

export interface Material {
  id: string
  sectionId: string
  sectionName: string
  title: string
  description: string | null
  originalFilename: string
  mimeType: string | null
  sizeBytes: number
  sha256: string
  status: 'clean' | 'deleted'
  uploadedByUserId: string | null
  createdAt: string
  updatedAt: string
}

export interface StorageQuota {
  quotaBytes: number
  usedBytes: number
  reservedBytes: number
  availableBytes: number
}

export interface UploadSession {
  id: string
  context: 'lesson' | 'submission' | 'avatar'
  sectionId: string | null
  filename: string
  mimeType: string | null
  sizeBytes: number
  expectedSha256: string | null
  chunkSizeBytes: number
  totalChunks: number
  uploadedChunks: number[]
  receivedChunks: number[]
  status: 'open' | 'completed' | 'aborted' | 'expired'
  expiresAt: string
  completedAt: string | null
  createdAt: string
}

export interface UploadRecord {
  id: string
  uploadSessionId: string
  sectionId: string | null
  context: 'lesson' | 'submission' | 'avatar'
  originalFilename: string
  mimeType: string | null
  sizeBytes: number
  sha256: string
  status: 'quarantined' | 'scanning' | 'clean' | 'infected' | 'rejected'
  blobId: string | null
  scanNote: string | null
  scannedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface StartUploadResponse {
  session: UploadSession
  chunkSizeBytes: number
}

export interface UploadStatusResponse {
  session: UploadSession
  upload: UploadRecord | null
}

// --- Phase 3: video lessons, processing pipeline & protected playback --------

export type LessonStatus =
  | 'uploading'
  | 'quarantined'
  | 'processing'
  | 'playable'
  | 'ready'
  | 'failed'
  | 'infected'

export type RenditionName = '240p' | '360p' | '720p' | '1080p'

export interface VideoLesson {
  id: string
  sectionId: string
  title: string
  description: string | null
  status: LessonStatus
  processingStage: string
  processingPercent: number
  errorCode: string | null
  errorMessage: string | null
  durationSeconds: number | null
  createdAt: string
  updatedAt: string
  playableAt: string | null
  readyAt: string | null
  failedAt: string | null
  sectionName?: string
  courseTitle?: string
  thumbnailUrl?: string | null
  isCreator?: boolean
}

export interface VideoLessonCreateResponse {
  lesson: VideoLesson
  uploadSession: UploadSession
  chunkSizeBytes: number
}

export interface LessonProgressEvent {
  lessonId: string
  institutionId: string
  stage: string
  percent: number
  correlationId?: string
  at: string
}

export interface VideoRenditionInfo {
  name: RenditionName
  status: 'pending' | 'processing' | 'ready' | 'failed'
  width: number
  height: number
  bandwidth?: number
  errorMessage: string | null
}

export interface VideoLessonProgress {
  lessonId: string
  status: LessonStatus
  stage: string
  percent: number
  errorCode: string | null
  errorMessage: string | null
  durationSeconds: number | null
  updatedAt: string
  playableAt: string | null
  readyAt: string | null
  failedAt: string | null
  latest: LessonProgressEvent | null
  events: LessonProgressEvent[]
  renditions: VideoRenditionInfo[]
  chunks: Record<string, number>
  transcripts: Array<{
    language: string
    status: 'pending' | 'processing' | 'ready' | 'failed'
    provider: string | null
    errorMessage: string | null
  }>
}

export interface SpriteMetadata {
  intervalSeconds: number
  columns: number
  rows: number
  tileWidth: number
  tileHeight: number
  frameCount: number
  durationSeconds: number
}

export interface PlaybackSession {
  lesson: VideoLesson
  playback: {
    token: string
    expiresAt: string
    masterPath: string
    renditions: Array<{
      name: RenditionName
      width: number
      height: number
      bandwidth: number
      url: string
    }>
    captions: Array<{
      language: string
      label: string
      provider: string | null
      path: string
    }>
    posterPath: string | null
    spritePath: string | null
    spriteMeta: SpriteMetadata | null
  }
}

export interface ProcessingIssue {
  id: string
  sectionId: string
  title: string
  status: LessonStatus
  processingStage: string
  processingPercent: number
  errorCode: string | null
  errorMessage: string | null
  durationSeconds: number | null
  originalFilename: string
  sizeBytes: number
  failedAt: string | null
  updatedAt: string
  chunks: { total: number; ready: number; failed: number }
  failedRenditions: RenditionName[]
  transcriptStatus: string | null
  transcriptError: string | null
  retryable: boolean
}
