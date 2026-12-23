# ADR-0008: Web application shell, auth flows and role-aware navigation

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.1–1.13, Phase 1 Step 6

## Context

Steps 1–5 built the API (email/phone OTP/Google auth, TOTP 2FA, institutions and
switching, RBAC/ABAC, audited impersonation) and only a static landing page plus the
persistent `ImpersonationBanner` existed in `apps/web`. The roadmap for Step 6 requires:

- login and signup screens (including the under-18 guardian consent flow);
- the phone OTP request/verify flow for new and existing accounts;
- TOTP two-factor enrollment and disablement;
- an institution switcher;
- a role-aware navigation shell that adapts to the caller's role and resolved permissions;
- the UI to launch and exit audited super-admin impersonation.

The API returns short-lived bearer access tokens in JSON and keeps rotating refresh tokens in
an httpOnly `learnloop_refresh` cookie scoped to `/api/v1/auth` (`SameSite=Strict`, CORS
allowlist from `WEB_ORIGIN` with credentials). The web app is server-rendered with TanStack
Start, so any browser-storage access must be client-only.

## Decision

### 1. Client auth layer (`apps/web/src/lib/api.ts`, `components/auth-provider.tsx`)

- `API_BASE` resolves from `import.meta.env.VITE_API_URL`, defaulting to
  `http://localhost:4000/api/v1` (same default as the Step 5 banner). All requests use
  `credentials: 'include'` so the refresh cookie is sent when needed.
- `rawRequest` wraps `fetch`, returns parsed JSON/undefined for 204, and turns RFC 9457
  `problem+json` responses into a typed `ApiError` carrying `status`, `title`, `detail`,
  `code`, field `errors` and `retryAfterSeconds`. `errorMessage()` renders them for banners.
- The normal access token is stored in `sessionStorage` under `learnloop.accessToken`
  (per-tab, cleared on sign-out). Impersonation tokens are never mixed into that slot: they
  stay in the existing `learnloop.impersonation` record created in Step 5.
- `AuthProvider` (mounted in `__root.tsx`) owns `status` (`loading`/`anonymous`/
  `authenticated`), `user`, the full `GET /auth/me` response, and an `api()` callback:
  - **Bootstrap order:** a non-expired impersonation token → stored access token →
    single-flight `POST /auth/refresh` (cookie rotation) → anonymous. Refreshed tokens are
    re-read via `/auth/me` so the claims/scopes are current.
  - **Request retry:** a 401 on the normal token triggers one refresh + retry; if refresh
    fails the local session is cleared and the route guard redirects to `/login`. A 401 on an
    impersonation token (`impersonation_inactive`) clears the impersonation record, reloads
    the admin session and retries under the admin token.
  - **Session helpers:** `establishSession({ accessToken })` saves the token and loads
    `/auth/me`; used after signup/login/OTP/2FA/Google callback/institution switch (the
    switch endpoint returns a fresh tenant-scoped token).
- `GET /auth/me` gained a top-level `platformAdmin` boolean (derived from
  `users.is_platform_admin`) so the shell only offers the operator launch page to real platform
  admins. The impersonated `/auth/me` reports `platformAdmin: false` for the target (covered in
  `verify-privacy`).

### 2. Routes and flows (TanStack file-based routes)

| Route | Purpose |
| --- | --- |
| `/login` (`routes/login/index.tsx`) | Email + password login; transitions inline to the TOTP challenge form when the API returns `{ twoFactorRequired, challengeToken }`; links to signup and OTP; "Continue with Google" navigates to `GET /api/v1/auth/google` after clearing any stored access token. |
| `/signup` (`routes/signup.tsx`) | Full name, email, password, optional phone, required date of birth; when the entered DOB is under 18 the guardian-consent checkbox is required client-side and `guardianConsent: true` is sent. Shows API validation/422 errors (`guardian_consent_required`). |
| `/login/otp` (`routes/login/otp.tsx`) | Two-step phone flow: request a code (shows `devCode` only when the API returns it outside production), then verify with optional new-account fields (full name, DOB, guardian consent when minor). Also transitions to the shared TOTP challenge form. |
| `/auth/callback` (`routes/auth/callback.tsx`) | Google OIDC landing page. Waits for `AuthProvider` bootstrap to rotate the refresh cookie set by the API and redirects to `/app`, or shows a retry message. It does not fire its own refresh so rotation is never duplicated. |
| `/app` (`routes/app/index.tsx`) | Dashboard: profile-completion warnings, impersonation notice, institution list with "Enter" switching and create-institution form, account summary, active institution summary and quick links. |
| `/app/institution` | Active institution details, branches list, and add-branch form when the caller holds `course:manage`. |
| `/app/members` | Member table (name, contact, role, status, joined) from `GET /institutions/current/members`; explains the 403 when the role lacks `user:invite`. |
| `/app/profile` | Profile status plus form to update `fullName`/`dateOfBirth` and record guardian consent for under-18 accounts via `PATCH /auth/me`; handles 400/422/403 errors from the API. |
| `/app/security` | Shows 2FA status; enrollment generates a secret (`POST /auth/2fa/setup`), displays the secret/`otpauth://` URL, and confirms with `POST /auth/2fa/enable`; disable sends code + optional password. Mutations are blocked in the UI during impersonation. |
| `/app/operator` | Platform-admin-only launch flow: target user ID (with optional "Use" picker from members of the active institution), institution ID (with datalist of own memberships / use active institution), reason. Calls `POST /operator/impersonate`, saves the returned token/session metadata via `saveImpersonationSession`, then hard-navigates to `/app` so the provider boots on the impersonation token and the existing banner shows target/operator/reason/countdown/exit. |

All authenticated pages are wrapped in `Protected` (`components/protected.tsx`), which shows a
loading state while the provider bootstraps, redirects anonymous visitors to `/login`, and
renders `AppShell`.

### 3. Role-aware application shell (`components/app-shell.tsx`, `lib/navigation.ts`)

- The shell shows the brand, a card with the active role name/description from
  `@learnloop/shared`'s `ROLE_DEFINITIONS`, primary navigation, a platform-operator section
  (only for `platformAdmin` when not impersonating), and a "Coming in later phases" list.
- `buildNavigation({ role, scopes, institutionId, platformAdmin, isImpersonating })` derives:
  - **Members** only when the active institution exists and the token's `scopes` include
    `user:invite`;
  - **Institution** only when an institution is active;
  - **Impersonate** only for platform admins outside an impersonation session;
  - **Upcoming modules** filtered by permissions (`content:*` → Courses & materials,
    `submission:create` → Assignments, `submission:grade`/`grade:publish` → Grading queue,
    `ai:tutor` → AI tutor, `attendance:*` → Live classes & attendance, `exam:*` → Exams,
    `fee:*` → Fees & reports). A student therefore sees Courses/Assignments/Exams/AI tutor
    placeholders, a teacher sees Courses/Grading/Attendance, an accountant sees Fees, etc.
- `AppShell` loads `GET /institutions` for the switcher. Changing the select calls
  `POST /auth/switch-institution`, adopts the returned access token via
  `establishSession`, reloads memberships and returns to `/app`. The switcher is disabled
  during impersonation and for inactive memberships.
- The top bar shows the effective user (target when impersonating), role and impersonation
  pills, and a sign-out button (`POST /auth/logout` then clear local state).
- The Step 5 `ImpersonationBanner` now also listens for a same-tab
  `learnloop:impersonation-changed` event dispatched by `saveImpersonationSession` /
  `clearImpersonationSession`, and its exit button returns to `/app` (restoring the admin
  session) instead of `/`.

### 4. Styling

`apps/web/src/styles.css` extends the existing dark theme with reusable primitives
(buttons, fields, alerts, pills, panels, tables, stack lists, auth split layout) and the
sidebar/topbar application shell, with a single-column layout below 900 px. No UI framework
or extra runtime dependency was added.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Store access token in `localStorage` | Survives tab close | Readable by any XSS payload indefinitely; shared across tabs | Keep it in `sessionStorage` and rotate refresh cookies via the existing httpOnly cookie |
| Keep access token in React state only | Smallest XSS window | Every reload needs a refresh round-trip before rendering; multi-step flows lose token on navigation | Persist per-tab access token and still refresh when expired/revoked |
| Route guards via TanStack `beforeLoad` + server session | SSR-authenticated redirects | Sessions are bearer tokens in browser storage, not cookies readable by the SSR server | Use a client `Protected` wrapper after bootstrap; SSR still renders a loading shell |
| Single monolithic `AppShell` page with tabs | Fewer routes | Deep links, back button and active nav state become manual | File-based `/app/*` routes with shared shell |
| Role-name switch for navigation | Simple | Custom roles/permission scopes drift from API decisions | Filter navigation from token `role` + `scopes` |
| Fetch current user via `signup`/`login` response only | One fewer request | Responses lack `scopes`, `twoFactorEnabled`, `platformAdmin`, `impersonation` | Always load `/auth/me` after obtaining a token |
| Use a component library / Tailwind | Faster styling | New dependencies and build config beyond the fixed stack | Small hand-written CSS matching the existing landing page |

## Consequences

- **Positive:** users can complete signup, phone OTP, password + TOTP login, Google callback,
  profile completion (including guardian consent), institution creation/switching, branch and
  member viewing, 2FA enrollment, and platform-admin impersonation entirely in the browser.
  The shell is permission-driven so it stays correct as roles and scopes change. Token
  refresh, impersonation fallback and error mapping live in one provider rather than per page.
- **Deliberate gaps / follow-ups:**
  - Dashboard cards for later phases (courses, assignments, exams, fees) are placeholders
    that unlock as those modules ship; there are no fake metrics.
  - Member invitations, role editing and institution settings update are not exposed in the
    UI yet (Step 3 API coverage remains the reference); the institution page only lists and
    adds branches.
  - The Google button navigates to the API and only completes when `GOOGLE_*` env vars are
    configured; the API's 503 problem response is shown as raw JSON in that case.
  - `AppShell` does not yet persist route-level scroll/unsaved-form state across institution
    switches; switching returns to `/app`.
  - Password reset / change-password are not part of Phase 1 auth scope and remain absent.
  - Web component tests and the full acceptance table arrive in Step 7; Step 6 is verified by
    TypeScript/build plus SSR smoke checks and the existing API suite (including the new
    `platformAdmin` assertion in `privacy:verify`).

## Verification

- `pnpm --filter @learnloop/web typecheck` — clean.
- `pnpm build` (5 tasks) — server, web (client + SSR bundle) and packages build, route tree
  regenerated with `/login/`, `/login/otp`, `/signup`, `/auth/callback`, `/app/`,
  `/app/institution`, `/app/members`, `/app/profile`, `/app/security`, `/app/operator`.
- SSR smoke check with API + `vite preview` running: `/`, `/login`, `/signup`, `/login/otp`,
  `/app` return HTTP 200 HTML with the app shell; `/api/v1/health/live` returns 200.
- `pnpm typecheck` (7 tasks) — clean.
- `pnpm test` — 104 unit tests (95 server in 15 files + 9 db visibility) pass.
- Existing verification suites re-run after the `/auth/me` addition: `db:verify-rls` 22,
  `auth:verify` 41, `institutions:verify` 89, `permissions:verify` 57, `privacy:verify` 54
  (now also asserting `platformAdmin === false` on an impersonated `/auth/me`).
