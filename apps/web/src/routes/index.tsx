import { Link, createFileRoute } from '@tanstack/react-router'
import { PERMISSIONS, ROLE_DEFINITIONS, SYSTEM_ROLES } from '@learnloop/shared'

import { useAuth } from '../components/auth-provider'

export const Route = createFileRoute('/')({ component: Home })

const PHASES = [
  {
    phase: 'Phase 0',
    weeks: 'Week 1',
    title: 'Foundation',
    detail:
      'Monorepo, Docker Compose stack, Drizzle + pgvector/pg_trgm migrations, health-checked API, worker and scheduler entry points.',
    status: 'done',
  },
  {
    phase: 'Phase 1',
    weeks: 'Weeks 2–3',
    title: 'Auth, tenancy, RBAC/ABAC',
    detail:
      'Email/phone OTP auth, institutions & branches, roles as data, PolicyService, RLS, guardian linking, idempotent CSV onboarding, audited impersonation, web UI.',
    status: 'next',
  },
  {
    phase: 'Phase 2',
    weeks: 'Weeks 4–5',
    title: 'Courses, storage & materials',
    detail:
      'Course structure, storage drivers, resumable 8 MB chunked uploads, quarantine + ClamAV, PDFs and lesson materials.',
    status: 'planned',
  },
  {
    phase: 'Phase 3',
    weeks: 'Weeks 6–8',
    title: 'Video pipeline',
    detail:
      'GOP-aligned chunked transcode, progressive HLS, signed playback, Whisper captions, progress over sockets.',
    status: 'planned',
  },
  {
    phase: 'Phase 4',
    weeks: 'Weeks 9–10',
    title: 'Assignments, grading & plagiarism',
    detail:
      'Versioned submissions with receipts, deadline scheduler, sandboxed autograder, similarity reports.',
    status: 'planned',
  },
  {
    phase: 'Phase 5',
    weeks: 'Weeks 11–12',
    title: 'AI tutor & semantic search',
    detail:
      'Chunking + embeddings, hybrid search with RRF, course-scoped tutor with citations, evaluation harness.',
    status: 'planned',
  },
  {
    phase: 'Phase 6',
    weeks: 'Weeks 13–14',
    title: 'Real-time & attendance',
    detail:
      'Live quiz engine, LiveKit classes, chat/polls, rotating QR attendance.',
    status: 'planned',
  },
  {
    phase: 'Phase 7',
    weeks: 'Weeks 15–16',
    title: 'Online exams',
    detail:
      'Attempts, server-authoritative timers, out-of-order-safe autosave, auto-submit, proctoring signals, results & re-evaluation.',
    status: 'planned',
  },
  {
    phase: 'Phase 8',
    weeks: 'Weeks 17–18',
    title: 'Parents, fees, notifications & audit',
    detail:
      'Parent portal, invoices and payments, SMS/email notifications, weekly PDF reports, hash-chained audit log.',
    status: 'planned',
  },
  {
    phase: 'Phase 9',
    weeks: 'Weeks 19–20',
    title: 'Hardening & delivery',
    detail:
      'Chaos tests, k6 load tests, dashboards, deployment.',
    status: 'planned',
  },
] as const

const FOUNDATIONS = [
  {
    name: 'Web',
    stack: 'TanStack Start · TanStack Router · React 19 · Vite',
    note: 'SSR frontend on http://localhost:3000',
  },
  {
    name: 'API',
    stack: 'NestJS modular monolith',
    note: 'http://localhost:4000/api/v1/health/live · OpenAPI at /docs',
  },
  {
    name: 'Worker & Scheduler',
    stack: 'NestJS application contexts',
    note: 'Separate entry points, ready for BullMQ in Phases 3, 4 and 8',
  },
  {
    name: 'Data',
    stack: 'PostgreSQL + pgvector + pg_trgm · Drizzle ORM · Redis · MinIO',
    note: 'Local stack defined in infra/docker-compose.yml',
  },
] as const

function Home() {
  const { status } = useAuth()
  return (
    <main>
      <header className="hero">
        <p className="eyebrow">Phase 1 · Auth, tenancy, RBAC &amp; operator controls</p>
        <h1>LearnLoop</h1>
        <p className="lede">
          A multi-tenant platform where coaching centers and schools run their
          whole teaching cycle in one place — lectures, AI tutor, assignments,
          exams, attendance, fees and parent communication.
        </p>
        <div className="hero-actions">
          {status === 'authenticated' ? (
            <Link className="button button--primary" to="/app">
              Open dashboard
            </Link>
          ) : (
            <>
              <Link className="button button--primary" to="/login">
                Sign in
              </Link>
              <Link className="button button--secondary" to="/signup">
                Create account
              </Link>
            </>
          )}
          <Link className="button button--ghost" to="/login/otp">
            Phone OTP sign-in
          </Link>
        </div>
      </header>

      <section aria-labelledby="foundations-heading">
        <h2 id="foundations-heading">What is wired up</h2>
        <div className="cards">
          {FOUNDATIONS.map((item) => (
            <article className="card" key={item.name}>
              <h3>{item.name}</h3>
              <p className="stack">{item.stack}</p>
              <p className="note">{item.note}</p>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="roles-heading">
        <h2 id="roles-heading">Seeded roles</h2>
        <p className="section-note">
          {SYSTEM_ROLES.length} system roles and {PERMISSIONS.length} permission
          keys are shared between the API and this frontend via{' '}
          <code>@learnloop/shared</code>.
        </p>
        <ul className="roles">
          {SYSTEM_ROLES.map((role) => (
            <li key={role}>
              <strong>{ROLE_DEFINITIONS[role].name}</strong>
              <span>{ROLE_DEFINITIONS[role].description}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="roadmap-heading">
        <h2 id="roadmap-heading">Roadmap</h2>
        <ol className="phases">
          {PHASES.map((item) => (
            <li key={item.phase} className={`phase phase--${item.status}`}>
              <div className="phase-head">
                <span className="phase-name">{item.phase}</span>
                <span className="phase-weeks">{item.weeks}</span>
                <span className="phase-status">{item.status}</span>
              </div>
              <h3>{item.title}</h3>
              <p>{item.detail}</p>
            </li>
          ))}
        </ol>
      </section>

      <footer>
        <p>
          LearnLoop v0.1.0 — see <code>README.md</code> and{' '}
          <code>docs/ROADMAP.md</code> for the step-by-step plan.
        </p>
      </footer>
    </main>
  )
}
