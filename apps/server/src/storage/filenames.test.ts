import { describe, expect, it } from 'vitest';
import {
  asciiFilenameFallback,
  contentDisposition,
  etagMatches,
  formatEtag,
  parseRangeHeader,
  sanitizeFilename,
} from './filenames';

describe('filename sanitisation', () => {
  it('strips path components, control characters and unsafe trailing dots', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Users\\me\\notes.pdf')).toBe('notes.pdf');
    expect(sanitizeFilename('bad\u0000name\u001f.pdf')).toBe('badname.pdf');
    expect(sanitizeFilename('file...  ')).toBe('file');
    expect(sanitizeFilename('..')).toBe('file');
    expect(sanitizeFilename('')).toBe('file');
    expect(sanitizeFilename('a<b>c:d"e|f?g*h.pdf')).toBe('a_b_c_d_e_f_g_h.pdf');
  });

  it('preserves Bangla names and truncates long names keeping the extension', () => {
    const bangla = 'ক্লাস ১ - রসায়ন নোট.pdf';
    expect(sanitizeFilename(bangla)).toBe(bangla);
    const long = sanitizeFilename(`${'x'.repeat(300)}.pdf`);
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith('.pdf')).toBe(true);
  });
});

describe('RFC 5987 Content-Disposition', () => {
  it('emits an ASCII fallback plus filename* for Unicode (Bangla) names', () => {
    const filename = 'ক্লাস ১ - রসায়ন নোট.pdf';
    const header = contentDisposition(filename);
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(/[\u0100-\uffff]/.test(header)).toBe(false);
    const expectedEncoded = encodeURIComponent(filename).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    expect(header).toContain(`filename*=UTF-8''${expectedEncoded}`);
    expect(header).toContain('filename*=UTF-8\'\'%E0%A6%95');
  });

  it('supports inline disposition and safe ASCII fallback', () => {
    const header = contentDisposition('report final.pdf', 'inline');
    expect(header).toBe('inline; filename="report final.pdf"; filename*=UTF-8\'\'report%20final.pdf');
    expect(asciiFilenameFallback('résumé.docx')).toBe('resume.docx');
    expect(asciiFilenameFallback('ক্লাস.pdf')).toMatch(/^[_ ]+\.pdf$/);
  });
});

describe('HTTP Range parsing', () => {
  it('parses explicit, open-ended and suffix ranges', () => {
    expect(parseRangeHeader(undefined, 100)).toEqual({ kind: 'none' });
    expect(parseRangeHeader('bytes=0-9', 100)).toEqual({ kind: 'range', start: 0, end: 9 });
    expect(parseRangeHeader('bytes=90-', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRangeHeader('bytes=-10', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRangeHeader('bytes=-500', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseRangeHeader('bytes=0-999', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseRangeHeader('bytes=5-5', 100)).toEqual({ kind: 'range', start: 5, end: 5 });
  });

  it('rejects malformed, multi-range, out-of-bounds and empty-object ranges as unsatisfiable', () => {
    for (const header of [
      'bytes=100-101',
      'bytes=50-10',
      'bytes=abc-def',
      'bytes=0-1,5-6',
      'items=0-1',
      'bytes=-',
      'bytes=-0',
      'bytes=5-3',
    ]) {
      expect(parseRangeHeader(header, 100), header).toEqual({ kind: 'unsatisfiable' });
    }
    expect(parseRangeHeader('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
  });
});

describe('ETag helpers', () => {
  const etag = formatEtag('abc123');
  it('formats quoted etags and compares If-None-Match lists/weak forms', () => {
    expect(etag).toBe('"abc123"');
    expect(etagMatches(undefined, etag)).toBe(false);
    expect(etagMatches('*', etag)).toBe(true);
    expect(etagMatches('"abc123"', etag)).toBe(true);
    expect(etagMatches('W/"abc123"', etag)).toBe(true);
    expect(etagMatches('"other", "abc123"', etag)).toBe(true);
    expect(etagMatches('"other"', etag)).toBe(false);
  });
});
