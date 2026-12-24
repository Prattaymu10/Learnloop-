import { z } from 'zod';

/**
 * Local-development placeholder secrets mirrored in .env.example.
 * `validateEnv` refuses to start with these when NODE_ENV=production.
 */
export const DEV_SECRETS = {
  JWT_ACCESS_SECRET: 'change-me-access-secret-min-32-chars-long',
  OTP_HASH_SECRET: 'change-me-otp-hash-secret-min-32-chars-long',
  ENCRYPTION_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  PII_PSEUDONYM_SECRET: 'change-me-pseudonym-secret-min-32-chars-long',
} as const;

export const DEV_DATABASE_URL =
  'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop';

const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z
    .string()
    .min(1)
    .default('http://localhost:3000')
    .describe('Comma-separated list of allowed browser origins'),
  /** Runtime connection as the RLS-bound `learnloop_app` role (never the owner). */
  DATABASE_URL: z.string().min(1).default(DEV_DATABASE_URL),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'log', 'debug', 'verbose']).default('log'),

  // --- Auth (Module 1) ---------------------------------------------------------
  JWT_ACCESS_SECRET: z.string().min(32).default(DEV_SECRETS.JWT_ACCESS_SECRET),
  OTP_HASH_SECRET: z.string().min(32).default(DEV_SECRETS.OTP_HASH_SECRET),
  /** 32 bytes, base64 encoded (AES-256-GCM for TOTP secrets). */
  ENCRYPTION_KEY: z.string().min(1).default(DEV_SECRETS.ENCRYPTION_KEY),
  /** HMAC key for stable pseudonyms in AI payloads (FR-1.13). */
  PII_PSEUDONYM_SECRET: z.string().min(32).default(DEV_SECRETS.PII_PSEUDONYM_SECRET),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Google OIDC is optional; empty client id disables the endpoints (503). */
  GOOGLE_CLIENT_ID: z.string().default(''),
  GOOGLE_CLIENT_SECRET: z.string().default(''),
  GOOGLE_REDIRECT_URI: z
    .string()
    .default('http://localhost:4000/api/v1/auth/google/callback'),

  // --- Storage, uploads and quarantine (Phase 2, Module 2) --------------------
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_ROOT: z.string().min(1).default('./infra/data/storage'),
  S3_ENDPOINT: z.string().default('http://localhost:9000'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().default('learnloop'),
  S3_SECRET_KEY: z.string().default('learnloop-secret'),
  S3_BUCKET: z.string().default('learnloop'),
  S3_FORCE_PATH_STYLE: z
    .string()
    .default('true')
    .transform((value) => value !== 'false' && value !== '0'),
  CLAMAV_HOST: z.string().default('localhost'),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /**
   * `inline` scans inside POST /uploads/:id/complete (deterministic dev/tests);
   * `async` enqueues the `media` BullMQ queue processed by the worker entry.
   */
  MEDIA_SCAN_MODE: z.enum(['inline', 'async']).default('inline'),
  /** Abandoned upload sessions are released after this many hours (default 24 h). */
  UPLOAD_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  /** Zero-reference blobs are garbage-collected after this grace period. */
  BLOB_ORPHAN_GRACE_HOURS: z.coerce.number().int().min(0).max(720).default(24),
  UPLOAD_CHUNK_SIZE_BYTES: z.coerce.number().int().min(1024).max(64 * 1024 * 1024).default(8 * 1024 * 1024),
});

/** Cross-field security checks (shape checks first, then policy checks). */
const envSchema = baseEnvSchema.superRefine((env, ctx) => {
  const key = Buffer.from(env.ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) {
    ctx.addIssue({
      code: 'custom',
      path: ['ENCRYPTION_KEY'],
      message: 'ENCRYPTION_KEY must be a base64-encoded 32-byte key',
    });
  }

  if (env.NODE_ENV !== 'production') return;

  for (const name of Object.keys(DEV_SECRETS) as Array<keyof typeof DEV_SECRETS>) {
    if (env[name] === DEV_SECRETS[name]) {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `${name} must not use the development placeholder in production`,
      });
    }
  }
  if (env.DATABASE_URL === DEV_DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: 'DATABASE_URL must not use the development default in production',
    });
  }
  if (!env.WEB_ORIGIN.startsWith('https://')) {
    ctx.addIssue({
      code: 'custom',
      path: ['WEB_ORIGIN'],
      message: 'WEB_ORIGIN must use https:// in production',
    });
  }
});

export type Env = z.infer<typeof baseEnvSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}
