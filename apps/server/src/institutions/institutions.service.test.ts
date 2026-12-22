import { describe, expect, it } from 'vitest';
import { slugifyInstitutionName } from './institutions.service';

describe('slugifyInstitutionName', () => {
  it('derives a lowercase hyphenated URL-safe slug', () => {
    expect(slugifyInstitutionName('  Sunrise Coaching Centre  ')).toBe('sunrise-coaching-centre');
    expect(slugifyInstitutionName('St. Mary’s High School')).toBe('st-mary-s-high-school');
    expect(slugifyInstitutionName('Café Élite')).toBe('cafe-elite');
  });

  it('caps the length and falls back for names with no usable characters', () => {
    expect(slugifyInstitutionName('a'.repeat(80)).length).toBeLessThanOrEqual(40);
    expect(slugifyInstitutionName('???')).toBe('institution');
    expect(slugifyInstitutionName('ab')).toBe('institution');
  });
});
