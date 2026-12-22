import { describe, expect, it } from 'vitest';
import {
  displayLinkCode,
  generateLinkCode,
  normalizeLinkCode,
} from './guardians.service';

describe('guardian link codes', () => {
  it('generates 8 unambiguous uppercase characters and displays them grouped', () => {
    for (let i = 0; i < 50; i += 1) {
      const code = generateLinkCode();
      expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
      expect(displayLinkCode(code)).toBe(`${code.slice(0, 4)}-${code.slice(4)}`);
    }
  });

  it('normalizes user-typed codes by uppercasing and stripping separators', () => {
    expect(normalizeLinkCode(' abcd-efgh ')).toBe('ABCDEFGH');
  });
});
