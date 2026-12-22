import { createHmac } from 'node:crypto';

/**
 * Pseudonymization for AI payloads (FR-1.13).
 *
 * AI providers / local LLMs must never receive direct identifiers (names,
 * emails, phone numbers, dates of birth or raw user ids). Every payload is
 * deep-cloned and scrubbed before it leaves the API process:
 *  - PII-named keys are replaced with `[REDACTED]`
 *  - identity keys (`userId`, `studentUserId`, ...) are replaced with an HMAC
 *    pseudonym stable for (secret, institution, user) so conversations keep
 *    continuity without revealing the real id
 *  - the prompt text is scrubbed for the actor's known PII values plus generic
 *    email / phone patterns
 */

export const REDACTED = '[REDACTED]';
export const REDACTED_NAME = '[REDACTED_NAME]';
export const REDACTED_EMAIL = '[REDACTED_EMAIL]';
export const REDACTED_PHONE = '[REDACTED_PHONE]';
export const REDACTED_DOB = '[REDACTED_DOB]';

export interface AiPseudonymContext {
  secret: string;
  institutionId: string;
  userId: string;
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  dateOfBirth?: string | null;
  /** Pseudonym prefix, e.g. `usr` -> `usr_ab12...` */
  prefix?: string;
}

export interface PseudonymizedPayload<T> {
  pseudonym: string;
  payload: T;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Stable HMAC pseudonym: non-reversible and scoped per institution. */
export function buildPseudonym(
  secret: string,
  institutionId: string,
  identifier: string,
  prefix = 'usr',
): string {
  const digest = createHmac('sha256', secret)
    .update(`${institutionId}:${identifier}`)
    .digest('hex')
    .slice(0, 16);
  return `${prefix}_${digest}`;
}

export function actorPseudonym(context: AiPseudonymContext): string {
  return buildPseudonym(
    context.secret,
    context.institutionId,
    context.userId,
    context.prefix ?? 'usr',
  );
}

export function scrubText(input: string, context: AiPseudonymContext): string {
  let output = input;

  // 1. Replace the actor's exact known identifiers first.
  const replacements: Array<[string | null | undefined, string]> = [
    [context.email, REDACTED_EMAIL],
    [context.phone, REDACTED_PHONE],
    [context.dateOfBirth, REDACTED_DOB],
  ];
  for (const [value, token] of replacements) {
    if (!value) continue;
    output = output.replace(new RegExp(escapeRegExp(value), 'gi'), token);
  }

  if (context.fullName && context.fullName.trim().length > 0) {
    const fullName = context.fullName.trim();
    output = output.replace(new RegExp(escapeRegExp(fullName), 'gi'), REDACTED_NAME);
    // Also scrub individual name parts so "Ayesha" cannot leak without the surname.
    for (const part of fullName.split(/\s+/)) {
      if (part.length >= 3) {
        output = output.replace(new RegExp(escapeRegExp(part), 'gi'), REDACTED_NAME);
      }
    }
  }

  // 2. Generic patterns catch PII the caller did not enumerate.
  output = output.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    REDACTED_EMAIL,
  );
  output = output.replace(/(?:\+|\b00)\d[\d\s\-().]{6,}\d\b/g, REDACTED_PHONE);

  return output;
}

const PII_KEY_SUFFIXES = [
  'fullname',
  'email',
  'phone',
  'phonenumber',
  'dateofbirth',
  'dob',
  'guardianconsentat',
  'guardianconsent',
  'password',
  'passwordhash',
  'ipaddress',
  'address',
  'useragent',
  'otpcode',
];

const PII_KEY_EXACT = new Set([
  'ip',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'challengetoken',
  'authtoken',
]);

const IDENTITY_KEY_SUFFIXES = [
  'userid',
  'studentuserid',
  'guardianuserid',
  'teacheruserid',
  'owneruserid',
  'actoruserid',
  'impersonatoruserid',
  'createdbyuserid',
];

function normalizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function isPiiKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (normalized === 'name') return false;
  if (PII_KEY_EXACT.has(normalized)) return true;
  return PII_KEY_SUFFIXES.some(
    (suffix) => normalized === suffix || normalized.endsWith(suffix),
  );
}

function isIdentityKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return IDENTITY_KEY_SUFFIXES.some((suffix) => normalized === suffix);
}

function scrubValue(value: unknown, context: AiPseudonymContext): unknown {
  if (typeof value === 'string') return scrubText(value, context);
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, context));
  if (typeof value !== 'object') return value;

  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isPiiKey(key)) {
      result[key] = REDACTED;
      continue;
    }
    if (isIdentityKey(key) && typeof child === 'string' && child.length > 0) {
      result[key] =
        child === context.userId ? actorPseudonym(context) : buildPseudonym(context.secret, context.institutionId, child);
      continue;
    }
    result[key] = scrubValue(child, context);
  }
  return result;
}

/**
 * Returns a deep-scrubbed copy of `payload` together with the actor's stable
 * pseudonym. The input object is never mutated.
 */
export function pseudonymizeAiPayload<T>(
  payload: T,
  context: AiPseudonymContext,
): PseudonymizedPayload<T> {
  if (!context.secret || context.secret.length < 32) {
    throw new Error('AI pseudonymization requires a secret of at least 32 characters');
  }
  const pseudonym = actorPseudonym(context);
  const scrubbed = scrubValue(payload, { ...context, prefix: context.prefix ?? 'usr' }) as T;
  return { pseudonym, payload: scrubbed };
}
