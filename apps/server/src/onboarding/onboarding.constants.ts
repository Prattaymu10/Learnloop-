export const ONBOARDING_QUEUE = 'io';
export const ONBOARDING_JOB_NAME = 'onboarding';

export const ONBOARDING_FILE_PREFIX = 'learnloop:onboarding:file:';
export const ONBOARDING_REPORT_PREFIX = 'learnloop:onboarding:report:';
export const ONBOARDING_FILE_TTL_SECONDS = 24 * 3600;
export const ONBOARDING_REPORT_TTL_SECONDS = 7 * 86_400;
export const ONBOARDING_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ONBOARDING_INVITE_TTL_DAYS = 7;

export interface OnboardingJobData {
  jobId: string;
  institutionId: string;
  userId: string;
  filename: string;
}

export interface OnboardingRowError {
  row: number;
  name?: string;
  roll?: string;
  section?: string;
  guardianPhone?: string;
  message: string;
}

export interface OnboardingDevInvite {
  row: number;
  guardianPhone: string;
  code: string;
}

export interface OnboardingResult {
  jobId: string;
  institutionId: string;
  totalRows: number;
  validRows: number;
  errorRows: number;
  studentsCreated: number;
  studentsMatched: number;
  enrollmentsCreated: number;
  enrollmentsUpdated: number;
  invitesCreated: number;
  invitesExisting: number;
  errors: OnboardingRowError[];
  /** Present only outside production while the SMS gateway is stubbed (ADR-0004). */
  devInvites?: OnboardingDevInvite[];
}

export interface OnboardingProgress {
  processed: number;
  total: number;
}
