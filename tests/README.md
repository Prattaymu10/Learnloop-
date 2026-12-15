# Tests

Cross-application test suites live here. Phase-specific suites are added as the matching phase lands.

| Folder | Tool | Scope | First needed |
| --- | --- | --- | --- |
| `e2e/` | Playwright | Full exam flow, live quiz with multiple browser contexts | Phase 7/9 |
| `load/` | k6 | Exam autosave (1,000 takers), quiz sockets (2,000 participants), uploads | Phase 9 |
| `chaos/` | Scripted scenarios | The 16 chaos acceptance tests in LearnLoop §15 | along Phases 3–9 |

Unit and integration tests live next to the code they test:
- `packages/shared/src/*.test.ts` — permissions matrix
- `packages/db/` — RLS and repository integration tests (Testcontainers, Phase 1+)
- `apps/server/src/**/*.test.ts` — policies, state machines, guards
- `apps/web/` — component tests (Phase 1+)
