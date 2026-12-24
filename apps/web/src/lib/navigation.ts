import { PERMISSION_DESCRIPTIONS, ROLE_DEFINITIONS, type Permission } from '@learnloop/shared'

export interface NavItem {
  label: string
  to: string
  description?: string
  /** Permission key the caller's scopes must include (any scope). */
  permission?: Permission
}

export interface UpcomingModule {
  label: string
  phase: string
  detail: string
}

export interface NavigationModel {
  primary: NavItem[]
  institution: NavItem[]
  operator: NavItem | null
  upcoming: UpcomingModule[]
  roleName: string
  roleDescription: string
}

export interface NavigationInput {
  role: string | null
  scopes: Record<string, string>
  institutionId: string | null
  platformAdmin: boolean
  isImpersonating: boolean
}

const MODULE_PLACEHOLDERS: Array<{
  label: string
  phase: string
  detail: string
  permissions: Permission[]
}> = [
  {
    label: 'Assignments',
    phase: 'Phase 4',
    detail: 'Versioned submissions, grading and plagiarism reports.',
    permissions: ['submission:create'],
  },
  {
    label: 'Grading queue',
    phase: 'Phase 4',
    detail: 'Review, annotate and grade student submissions.',
    permissions: ['submission:grade', 'grade:publish'],
  },
  {
    label: 'AI tutor',
    phase: 'Phase 5',
    detail: 'Course-scoped tutor with citations and privacy-safe prompts.',
    permissions: ['ai:tutor'],
  },
  {
    label: 'Live classes & attendance',
    phase: 'Phase 6',
    detail: 'Live quizzes, class chat and rotating-QR attendance.',
    permissions: ['attendance:mark', 'attendance:view'],
  },
  {
    label: 'Exams',
    phase: 'Phase 7',
    detail: 'Timed online exams with autosave and proctoring signals.',
    permissions: ['exam:take', 'exam:manage'],
  },
  {
    label: 'Fees & reports',
    phase: 'Phase 8',
    detail: 'Invoices, payments and weekly parent reports.',
    permissions: ['fee:view', 'fee:manage'],
  },
]

export function buildNavigation(input: NavigationInput): NavigationModel {
  const roleDefinition = input.role ? ROLE_DEFINITIONS[input.role as keyof typeof ROLE_DEFINITIONS] : undefined
  const has = (permission: Permission): boolean => Boolean(input.scopes[permission])

  const primary: NavItem[] = [{ label: 'Dashboard', to: '/app', description: 'Overview and active institution' }]

  if (input.institutionId) {
    primary.push({
      label: 'Institution',
      to: '/app/institution',
      description: 'Institution settings and branches',
    })
  }
  if (input.institutionId && (has('content:view') || has('content:upload'))) {
    primary.push({
      label: 'Courses & materials',
      to: '/app/courses',
      description: 'Courses, sections and lesson materials',
    })
  }
  if (input.institutionId && has('content:upload')) {
    primary.push({
      label: 'My uploads',
      to: '/app/library',
      description: 'Teacher library of materials you uploaded',
    })
    primary.push({
      label: 'Processing issues',
      to: '/app/video-issues',
      description: 'Retry or discard failed video processing jobs',
    })
  }
  if (input.institutionId && has('user:invite')) {
    primary.push({
      label: 'Members',
      to: '/app/members',
      description: PERMISSION_DESCRIPTIONS['user:invite'],
    })
  }
  primary.push(
    { label: 'Profile', to: '/app/profile', description: 'Name, date of birth and guardian consent' },
    { label: 'Security', to: '/app/security', description: 'Two-factor authentication and sessions' },
  )

  const upcoming = MODULE_PLACEHOLDERS.filter((module) =>
    module.permissions.some((permission) => has(permission)),
  ).map(({ label, phase, detail }) => ({ label, phase, detail }))

  return {
    primary,
    institution: [],
    operator:
      input.platformAdmin && !input.isImpersonating
        ? {
            label: 'Impersonate',
            to: '/app/operator',
            description: 'Start a 30-minute audited support session',
          }
        : null,
    upcoming,
    roleName: roleDefinition?.name ?? (input.role ? input.role : 'No institution role'),
    roleDescription:
      roleDefinition?.description ??
      (input.institutionId
        ? 'No role is assigned for the active institution.'
        : 'Choose an institution to load your role permissions.'),
  }
}
