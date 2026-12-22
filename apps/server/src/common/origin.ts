import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';

/**
 * CSRF defence-in-depth alongside SameSite=Strict cookies: reject browser
 * requests carrying a foreign Origin header for state-changing routes.
 */
export function assertAllowedOrigin(
  req: Pick<Request, 'headers'>,
  webOriginSetting: string,
): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const allowed = webOriginSetting
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (!allowed.includes(origin)) {
    throw new ForbiddenException('Origin not allowed');
  }
}
