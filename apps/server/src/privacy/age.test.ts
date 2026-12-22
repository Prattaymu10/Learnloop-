import { describe, expect, it } from 'vitest';
import {
  calculateAge,
  isMinorDateOfBirth,
  isPlausibleDateOfBirth,
  parseCalendarDate,
  requiresGuardianConsent,
} from './age';

describe('privacy age helpers (FR-1.13)', () => {
  it('parses only real calendar dates', () => {
    expect(parseCalendarDate('2008-02-29')).toEqual({ year: 2008, month: 2, day: 29 });
    expect(parseCalendarDate('2009-02-29')).toBeNull();
    expect(parseCalendarDate('2001-13-01')).toBeNull();
    expect(parseCalendarDate('01-01-2001')).toBeNull();
  });

  it('treats a user as a minor until the start of their 18th birthday (UTC)', () => {
    const dayBefore18 = new Date('2026-06-14T23:59:59Z');
    const dayOf18 = new Date('2026-06-15T00:00:00Z');
    expect(calculateAge('2008-06-15', dayBefore18)).toBe(17);
    expect(calculateAge('2008-06-15', dayOf18)).toBe(18);
    expect(isMinorDateOfBirth('2008-06-15', dayBefore18)).toBe(true);
    expect(isMinorDateOfBirth('2008-06-15', dayOf18)).toBe(false);
  });

  it('handles leap-day birthdays on non-leap years', () => {
    // 2008-02-29 + 18 years: 2026 is not a leap year; the 18th birthday is 2026-03-01.
    expect(calculateAge('2008-02-29', new Date('2026-02-28T12:00:00Z'))).toBe(17);
    expect(calculateAge('2008-02-29', new Date('2026-03-01T00:00:00Z'))).toBe(18);
  });

  it('requires consent only for minors without a recorded consent timestamp', () => {
    const now = new Date('2026-06-15T00:00:00Z');
    expect(requiresGuardianConsent('2010-01-01', null, now)).toBe(true);
    expect(requiresGuardianConsent('2010-01-01', new Date('2025-01-01T00:00:00Z'), now)).toBe(false);
    expect(requiresGuardianConsent('1990-01-01', null, now)).toBe(false);
    expect(requiresGuardianConsent(null, null, now)).toBe(false);
  });

  it('validates plausible dates of birth', () => {
    const now = new Date('2026-06-15T00:00:00Z');
    expect(isPlausibleDateOfBirth('1990-01-01', now)).toBe(true);
    expect(isPlausibleDateOfBirth('2026-06-15', now)).toBe(true);
    expect(isPlausibleDateOfBirth('2026-06-16', now)).toBe(false);
    expect(isPlausibleDateOfBirth('1899-12-31', now)).toBe(false);
    expect(isPlausibleDateOfBirth('1800-01-01', now)).toBe(false);
    expect(isPlausibleDateOfBirth('not-a-date', now)).toBe(false);
  });
});
