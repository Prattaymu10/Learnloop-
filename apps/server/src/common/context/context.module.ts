import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { ClsModule } from 'nestjs-cls';
import { CORRELATION_ID_HEADER, type AppContextStore } from './app-context';

/** Accept a caller-supplied correlation id only if it is short and log-safe. */
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Global request context (nestjs-cls). Mounted as middleware on every route:
 *  - reuses a valid incoming `x-correlation-id` or generates a UUID
 *  - echoes the correlation id on every response
 *  - prepares typed slots for userId / institutionId (filled by auth in Step 2/3)
 */
export const AppContextModule = ClsModule.forRoot({
  global: true,
  middleware: {
    mount: true,
    generateId: true,
    idGenerator: (req: Request) => {
      const incoming = req.headers[CORRELATION_ID_HEADER];
      return typeof incoming === 'string' && CORRELATION_ID_PATTERN.test(incoming)
        ? incoming
        : randomUUID();
    },
    setup: (cls, _req: Request, res: Response) => {
      const correlationId = cls.getId() as string;
      cls.set('correlationId', correlationId);
      if (res && typeof res.setHeader === 'function') {
        res.setHeader(CORRELATION_ID_HEADER, correlationId);
      }
    },
  },
});

export type { AppContextStore };
