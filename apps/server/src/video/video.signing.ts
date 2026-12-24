import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Pure HMAC signing and playlist rewriting helpers for protected HLS playback
 * (FR-3.6). Playlists are served by the API after an enrollment/ABAC check and
 * every segment/key URI is rewritten to a short-lived signed URL so raw storage
 * keys never reach the browser.
 */

export type SignedUrlKind = 'playlist' | 'segment' | 'key' | 'caption' | 'poster' | 'sprite';

export interface PlaybackTokenPayload {
  lid: string;
  iid: string;
  uid: string;
  /** Unix seconds. */
  exp: number;
}

function hmac(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

export function signPlaybackToken(secret: string, payload: PlaybackTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${hmac(secret, body)}`;
}

export function verifyPlaybackToken(
  secret: string,
  token: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): PlaybackTokenPayload | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = hmac(secret, body);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<PlaybackTokenPayload>;
    if (
      typeof parsed.lid !== 'string' ||
      typeof parsed.iid !== 'string' ||
      typeof parsed.uid !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (parsed.exp <= nowSeconds) return null;
    return parsed as PlaybackTokenPayload;
  } catch {
    return null;
  }
}

function urlMaterial(lessonId: string, kind: SignedUrlKind, name: string, exp: number): string {
  return `${lessonId}:${kind}:${name}:${exp}`;
}

export function signUrl(
  secret: string,
  input: { lessonId: string; kind: SignedUrlKind; name: string; exp: number },
): string {
  return hmac(secret, urlMaterial(input.lessonId, input.kind, input.name, input.exp));
}

export function verifyUrlSignature(
  secret: string,
  input: {
    lessonId: string;
    kind: SignedUrlKind;
    name: string;
    exp: string | number | undefined;
    sig: string | undefined;
  },
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  const exp = typeof input.exp === 'number' ? input.exp : Number(input.exp);
  if (!Number.isFinite(exp) || !Number.isInteger(exp) || exp <= nowSeconds) return false;
  if (!input.sig) return false;
  const expected = signUrl(secret, {
    lessonId: input.lessonId,
    kind: input.kind,
    name: input.name,
    exp,
  });
  const a = Buffer.from(input.sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signedQuery(
  secret: string,
  input: { lessonId: string; kind: SignedUrlKind; name: string; exp: number },
): string {
  const sig = signUrl(secret, input);
  return `exp=${input.exp}&sig=${sig}`;
}

/**
 * Rewrites master playlist variant URIs (`360p/index.m3u8`) into short-lived
 * signed rendition-playlist URLs. Comments/blank lines are preserved.
 */
export function rewriteMasterPlaylist(
  content: string,
  sign: (rendition: string) => string,
): string {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const output = lines.map((rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) return rawLine;
    const match = /^([A-Za-z0-9_-]+)\/index\.m3u8(?:\?.*)?$/.exec(line);
    if (!match) return rawLine;
    const query = sign(match[1]);
    return `${match[1]}/index.m3u8${query ? `?${query}` : ''}`;
  });
  return output.join('\n');
}

/**
 * Rewrites segment URIs and `#EXT-X-KEY` key URI inside a rendition playlist
 * into short-lived signed URLs. Relative URIs stay relative so the browser
 * resolves them against the API playlist URL.
 */
export function rewriteRenditionPlaylist(
  content: string,
  sign: { segment: (name: string) => string; key: () => string },
): string {
  const output: string[] = [];
  for (const rawLine of content.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      output.push(rawLine);
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const query = sign.key();
      output.push(
        rawLine.replace(/URI="([^"]+)"/, (_match, uri: string) => {
          const base = uri.split('?')[0];
          return `URI="${base}${query ? `?${query}` : ''}"`;
        }),
      );
      continue;
    }
    if (line.startsWith('#')) {
      output.push(rawLine);
      continue;
    }
    const base = line.split('?')[0];
    if (!/^[A-Za-z0-9._-]+$/.test(base) || base.includes('..')) {
      output.push(rawLine);
      continue;
    }
    const query = sign.segment(base);
    output.push(`${base}${query ? `?${query}` : ''}`);
  }
  return output.join('\n');
}
