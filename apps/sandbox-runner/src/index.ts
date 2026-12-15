import http from 'node:http';

/**
 * LearnLoop sandbox-runner (skeleton).
 *
 * Design constraints from the spec (Module 4, FR-4.4 / FR-4.5):
 *  - runs on an isolated host/VM with no database credentials and no app secrets
 *  - every submission runs in a fresh, locked-down container:
 *    no network, read-only rootfs, tmpfs workdir, CPU/memory/PID limits,
 *    wall-clock timeout, output cap, non-root user, default seccomp profile
 *  - receives code + tests and returns verdicts through a narrow API
 *
 * Phase 0 only exposes /health and a placeholder /run endpoint. The real
 * executor, verdicts and container hardening land in Phase 4 (Module 4).
 */
const port = Number(process.env.SANDBOX_PORT ?? 4100);
const startedAt = Date.now();

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';

  if (req.method === 'GET' && url === '/health') {
    sendJson(res, 200, {
      status: 'ok',
      service: 'learnloop-sandbox-runner',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    });
    return;
  }

  if (req.method === 'POST' && url === '/run') {
    sendJson(res, 501, {
      error: 'not_implemented',
      message: 'Sandboxed execution is implemented in Phase 4 (Module 4, FR-4.4).',
    });
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`LearnLoop sandbox-runner listening on http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
