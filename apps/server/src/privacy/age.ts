/**
 * Date-of-birth helpers for FR-1.13: store date_of_birth, require
 * guardian_consent_at for under-18 accounts.
 *
 * `date_of_birth` is a calendar date (YYYY-MM-DD) with no timezone. Ages are
 * computed in UTC against the calendar date of `now` so results are stable
 * across server timezones. A person is a minor until the start of their 18th
 * birthday (UTC).
 */

export const ADULT_AGE = 18;
export const MAX_PLAUSIBLE_AGE = 120;

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

export function parseCalendarDate(value: string): CalendarDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** True when `value` is a real YYYY-MM-DD calendar date in 1900..today. */
export function isPlausibleDateOfBirth(value: string, now: Date = new Date()): boolean {
  const parsed = parseCalendarDate(value);
  if (!parsed) return false;
  if (parsed.year < 1900) return false;
  const today = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate() };
  if (
    parsed.year > today.year ||
    (parsed.year === today.year && parsed.month > today.month) ||
    (parsed.year === today.year && parsed.month === today.month && parsed.day > today.day)
  ) {
    return false;
  }
  const age = calculateAge(value, now);
  return age >= 0 && age <= MAX_PLAUSIBLE_AGE;
}

/** Completed years of age on the UTC calendar date of `now`. */
export function calculateAge(dateOfBirth: string, now: Date = new Date()): number {
  const parsed = parseCalendarDate(dateOfBirth);
  if (!parsed) {
    throw new Error(`Invalid date_of_birth: ${dateOfBirth}`);
  }
  let age = now.getUTCFullYear() - parsed.year;
  const month = now.getUTCMonth() + 1;
  const day = now.getUTCDate();
  if (month < parsed.month || (month === parsed.month && day < parsed.day)) {
    age -= 1;
  }
  return age;
}

export function isMinorDateOfBirth(
  dateOfBirth: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!dateOfBirth) return false;
  if (!parseCalendarDate(dateOfBirth)) return false;
  return calculateAge(dateOfBirth, now) < ADULT_AGE;
}

export function requiresGuardianConsent(
  dateOfBirth: string | null | undefined,
  guardianConsentAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  return isMinorDateOfBirth(dateOfBirth, now) && !guardianConsentAt;
}
