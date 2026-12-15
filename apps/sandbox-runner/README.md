# sandbox-runner

Isolated service that compiles and runs student code for autograding (Module 4, FR-4.4–FR-4.5).

**Security posture**

- Runs on its own host/VM, never next to the API/worker/database.
- Holds **no** database credentials and **no** application secrets.
- Every run uses a fresh container: no network, read-only root filesystem, tmpfs workdir,
  CPU/memory/PID limits, wall-clock timeout, output cap, non-root user, default seccomp profile.
- The grading worker sends code + tests and receives verdicts through a narrow API:
  `Accepted`, `Wrong Answer`, `Time Limit Exceeded`, `Memory Limit Exceeded`, `Runtime Error`, `Compile Error`.

**Status (Phase 0):** skeleton only — `GET /health` and a placeholder `POST /run` (501).

**Planned (Phase 4):**

1. `POST /runs` accepts a run spec (language, source archive reference, test cases, limits).
2. Per-run container lifecycle with `--network none`, `--read-only`, `--tmpfs /work`, `--pids-limit`, `--memory`, `--cpus`, `--user`.
3. Kill and reap on timeout; stream-capped stdout/stderr comparison against expected outputs.
4. Hardening tests: fork bomb, infinite loop, network call, `/etc/passwd` read, 10 GB output (chaos test #8).
