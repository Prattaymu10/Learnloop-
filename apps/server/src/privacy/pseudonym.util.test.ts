import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  REDACTED_DOB,
  REDACTED_EMAIL,
  REDACTED_NAME,
  REDACTED_PHONE,
  actorPseudonym,
  buildPseudonym,
  pseudonymizeAiPayload,
  scrubText,
  type AiPseudonymContext,
} from './pseudonym.util';

const context: AiPseudonymContext = {
  secret: 's'.repeat(48),
  institutionId: '11111111-1111-1111-1111-111111111111',
  userId: 'user-123',
  fullName: 'Ayesha Rahman',
  email: 'ayesha@example.com',
  phone: '+8801712345678',
  dateOfBirth: '2009-04-05',
};

describe('AI payload pseudonymization (FR-1.13)', () => {
  it('builds stable, scoped HMAC pseudonyms', () => {
    const first = buildPseudonym(context.secret, context.institutionId, 'user-123');
    const second = buildPseudonym(context.secret, context.institutionId, 'user-123');
    expect(first).toBe(second);
    expect(first).toMatch(/^usr_[0-9a-f]{16}$/);
    expect(first).not.toContain('user-123');

    expect(buildPseudonym('t'.repeat(48), context.institutionId, 'user-123')).not.toBe(first);
    expect(buildPseudonym(context.secret, 'other-institution', 'user-123')).not.toBe(first);
    expect(buildPseudonym(context.secret, context.institutionId, 'user-123', 'stu')).toMatch(
      /^stu_[0-9a-f]{16}$/,
    );
    expect(actorPseudonym(context)).toBe(first);
  });

  it('scrubs known identifiers and generic patterns from free text', () => {
    const text =
      'Ayesha asked about Ayesha Rahman. Email ayesha@example.com or other.person@school.edu, ' +
      'call +8801712345678 or +1 (555) 123-4567; DOB 2009-04-05.';
    const scrubbed = scrubText(text, context);
    expect(scrubbed).not.toContain('Ayesha');
    expect(scrubbed).not.toContain('ayesha@example.com');
    expect(scrubbed).not.toContain('other.person@school.edu');
    expect(scrubbed).not.toContain('+8801712345678');
    expect(scrubbed).not.toContain('2009-04-05');
    expect(scrubbed).toContain(REDACTED_NAME);
    expect(scrubbed).toContain(REDACTED_EMAIL);
    expect(scrubbed).toContain(REDACTED_PHONE);
    expect(scrubbed).toContain(REDACTED_DOB);
  });

  it('deep-redacts PII keys, pseudonymizes identity keys and preserves the input', () => {
    const input = {
      prompt: 'Explain photosynthesis for Ayesha',
      userId: 'user-123',
      studentUserId: 'student-456',
      fullName: 'Ayesha Rahman',
      email: 'ayesha@example.com',
      phone: '+8801712345678',
      dateOfBirth: '2009-04-05',
      guardianConsentAt: '2026-01-01T00:00:00.000Z',
      courseTitle: 'Biology 101',
      maxTokens: 1024,
      zip: '1207',
      nested: {
        ownerUserId: 'user-123',
        address: '12 Green Road',
        answers: [{ text: 'Response by ayesha@example.com', score: 4 }],
      },
    };
    const snapshot = JSON.stringify(input);

    const result = pseudonymizeAiPayload(input, context);
    const payload = result.payload as typeof input;

    expect(JSON.stringify(input)).toBe(snapshot);
    expect(result.pseudonym).toBe(actorPseudonym(context));
    expect(payload.userId).toBe(result.pseudonym);
    expect(payload.studentUserId).toMatch(/^usr_[0-9a-f]{16}$/);
    expect(payload.studentUserId).not.toBe('student-456');
    expect(payload.fullName).toBe(REDACTED);
    expect(payload.email).toBe(REDACTED);
    expect(payload.phone).toBe(REDACTED);
    expect(payload.dateOfBirth).toBe(REDACTED);
    expect(payload.guardianConsentAt).toBe(REDACTED);
    expect(payload.courseTitle).toBe('Biology 101');
    expect(payload.maxTokens).toBe(1024);
    expect(payload.zip).toBe('1207');
    expect(payload.prompt).not.toContain('Ayesha');
    expect(payload.nested.ownerUserId).toBe(result.pseudonym);
    expect(payload.nested.address).toBe(REDACTED);
    expect(payload.nested.answers[0].text).not.toContain('ayesha@example.com');
    expect(payload.nested.answers[0].score).toBe(4);
  });

  it('refuses to pseudonymize without a strong secret', () => {
    expect(() => pseudonymizeAiPayload({ prompt: 'hello' }, { ...context, secret: 'short' })).toThrow(
      /at least 32/,
    );
  });
});
