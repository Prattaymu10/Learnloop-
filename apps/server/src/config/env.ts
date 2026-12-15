import { z } from 'zod';

/**
 * Environment configuration validated at boot (Non-functional requirements §14.1).
 * Unknown variables are ignored; every value consumed by the server is declared here.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z
    .string()
    .min(1)
    .default('http://localhost:3000')
    .describe('Comma-separated list of allowed browser origins'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://learnloop:learnloop@localhost:5432/learnloop'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'log', 'debug', 'verbose']).default('log'),
});

export type Env = z.infer<typeof envSchema>;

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
