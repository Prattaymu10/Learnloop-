/**
 * Filename sanitisation, RFC 5987 Content-Disposition and HTTP Range parsing.
 * Shared by material downloads and storage drivers; unit-tested without a DB.
 */

/** Removes path components, control characters and unsafe trailing dots/spaces. */
export function sanitizeFilename(filename: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const cleaned = base.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  if (cleaned.length <= 200) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  if (dot <= 0) return cleaned.slice(0, 200);
  const extension = cleaned.slice(dot).slice(0, 16);
  return `${cleaned.slice(0, 200 - extension.length)}${extension}`;
}

/** Percent-encodes a filename per RFC 5987 `attr-char`. */
export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** ASCII fallback used by legacy user agents alongside `filename*`. */
export function asciiFilenameFallback(filename: string): string {
  const ascii = filename
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .trim();
  return ascii || 'file';
}

/**
 * Builds a Content-Disposition header with both a quoted ASCII fallback and the
 * RFC 5987 UTF-8 `filename*` parameter (handles Bangla and other Unicode names).
 */
export function contentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment',
): string {
  const safe = sanitizeFilename(filename);
  const fallback = asciiFilenameFallback(safe);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

export interface ParsedRange {
  start: number;
  end: number;
}

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * Parses a single `Range: bytes=...` header. Multi-range requests are treated as
 * unsatisfiable (RFC 9110 allows ignoring or rejecting; 416 is unambiguous).
 */
export function parseRangeHeader(header: string | undefined, sizeBytes: number): RangeParseResult {
  if (!header) return { kind: 'none' };
  const trimmed = header.trim();
  if (!trimmed.startsWith('bytes=')) return { kind: 'unsatisfiable' };
  const spec = trimmed.slice('bytes='.length);
  if (!spec || spec.includes(',')) return { kind: 'unsatisfiable' };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'unsatisfiable' };
  const [, startRaw, endRaw] = match;
  if (sizeBytes <= 0) return { kind: 'unsatisfiable' };

  if (startRaw === '' && endRaw === '') return { kind: 'unsatisfiable' };
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, sizeBytes - suffix);
    return { kind: 'range', start, end: sizeBytes - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= sizeBytes) {
    return { kind: 'unsatisfiable' };
  }
  let end = endRaw === '' ? sizeBytes - 1 : Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
  end = Math.min(end, sizeBytes - 1);
  return { kind: 'range', start, end };
}

export function formatEtag(sha256: string): string {
  return `"${sha256}"`;
}

/** Weak comparison for If-None-Match (accepts quoted or bare hashes). */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const target = etag.trim().replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .some((value) => value === target);
}
