# Load tests (k6)

Planned for Phase 9 (see `docs/ROADMAP.md`):

- `autosave.js` — 1,000 concurrent exam takers saving every 5 s; target p95 < 150 ms.
- `quiz-sockets.js` — 2,000 simulated participants; answer-to-leaderboard < 1 s.
- `uploads.js` — concurrent large uploads; flat server memory.
