import { describe, expect, it } from 'vitest';
import {
  buildVtt,
  buildMasterPlaylist,
  computeChunkBoundaries,
  formatVttTimestamp,
  parseChunkPlaylist,
  parseProgressPercent,
  parseVtt,
  parseVttTime,
  playlistSegmentUris,
  assembleRenditionPlaylist,
} from './video.utils';
import {
  rewriteMasterPlaylist,
  rewriteRenditionPlaylist,
  signedQuery,
  signPlaybackToken,
  signUrl,
  verifyPlaybackToken,
  verifyUrlSignature,
} from './video.signing';
import {
  computeBackoffMs,
  errorCodeOf,
  errorMessageOf,
  isPermanentVideoError,
  PermanentVideoError,
  RetryableVideoError,
} from './video.errors';
import { assertLessonTransition, canTransitionLesson, isPlayableStatus } from './video.state';
import { transcodeLogicalKey, transcodeJobId } from './video.constants';

describe('computeChunkBoundaries', () => {
  it('splits on the first keyframe at/after each target interval', () => {
    const boundaries = computeChunkBoundaries(300_000, [0, 10, 60, 119, 121, 180, 239, 241, 290], 120_000);
    expect(boundaries.map((chunk) => chunk.startMs)).toEqual([0, 121_000, 241_000]);
    expect(boundaries.map((chunk) => chunk.endMs)).toEqual([121_000, 241_000, 300_000]);
  });

  it('merges a trailing chunk shorter than 25% of the target into the previous chunk', () => {
    const boundaries = computeChunkBoundaries(130_000, [0, 119, 120], 120_000);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]).toMatchObject({ startMs: 0, endMs: 130_000 });
  });

  it('falls back to a single chunk when there are no usable keyframes', () => {
    const boundaries = computeChunkBoundaries(90_500, [], 120_000);
    expect(boundaries).toEqual([{ index: 0, startMs: 0, endMs: 90_500 }]);
  });

  it('ignores duplicate, non-finite and out-of-range keyframes', () => {
    const boundaries = computeChunkBoundaries(
      250_000,
      [Number.NaN, -5, 0, 0, 100, 100, 200, 260],
      120_000,
    );
    expect(boundaries.map((chunk) => [chunk.startMs, chunk.endMs])).toEqual([
      [0, 200_000],
      [200_000, 250_000],
    ]);
  });
});

describe('parseProgressPercent', () => {
  it('parses out_time_us and out_time_ms as microseconds', () => {
    expect(parseProgressPercent('out_time_us=60000000', 120_000)).toBe(50);
    expect(parseProgressPercent('out_time_ms=30000000', 120_000)).toBe(25);
    expect(parseProgressPercent('frame=42', 120_000)).toBeNull();
  });

  it('clamps progress to 0..100 and rounds to one decimal place', () => {
    expect(parseProgressPercent('out_time_us=999999999', 120_000)).toBe(100);
    expect(parseProgressPercent('out_time_us=0', 120_000)).toBe(0);
    expect(parseProgressPercent('out_time_us=1000000', 3_000)).toBe(33.3);
  });

  it('returns null for invalid durations', () => {
    expect(parseProgressPercent('out_time_us=1000', 0)).toBeNull();
    expect(parseProgressPercent('out_time_us=abc', 120_000)).toBeNull();
  });
});

describe('WebVTT helpers', () => {
  it('formats timestamps and builds VTT cues', () => {
    expect(formatVttTimestamp(0)).toBe('00:00:00.000');
    expect(formatVttTimestamp(3725.5)).toBe('01:02:05.500');
    const vtt = buildVtt([
      { start: 0, end: 2.5, text: 'Hello --> world' },
      { start: 3, end: 3, text: 'line\nbreak' },
    ]);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:00.000 --> 00:00:02.500\nHello -> world');
    expect(vtt).toContain('line break');
  });

  it('parses VTT back into timed segments', () => {
    const vtt = [
      'WEBVTT',
      '',
      '1',
      '00:00:01.000 --> 00:00:03.500',
      'First cue',
      '',
      '00:00:04.000 --> 00:00:05.000',
      'Second',
      'cue',
      '',
    ].join('\n');
    expect(parseVtt(vtt)).toEqual([
      { start: 1, end: 3.5, text: 'First cue' },
      { start: 4, end: 5, text: 'Second cue' },
    ]);
    expect(parseVttTime('00:02:03.250')).toBeCloseTo(123.25, 5);
    expect(parseVttTime('02:03.250')).toBeCloseTo(123.25, 5);
    expect(parseVttTime('nonsense')).toBe(0);
  });
});

describe('M3U8 playlist helpers', () => {
  const chunkPlaylist = (names: string[], keyLine?: string) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:0',
      ...(keyLine ? [keyLine] : []),
      ...names.flatMap((name) => ['#EXTINF:4.000,', name]),
      '#EXT-X-ENDLIST',
    ].join('\n');

  it('parses segments, target duration, sequence and key lines', () => {
    const parsed = parseChunkPlaylist(
      chunkPlaylist(['a0.ts', 'a1.ts'], '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01'),
    );
    expect(parsed.targetDuration).toBe(4);
    expect(parsed.mediaSequence).toBe(0);
    expect(parsed.segments.map((segment) => segment.uri)).toEqual(['a0.ts', 'a1.ts']);
    expect(parsed.keyLines).toEqual(['#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01']);
    expect(playlistSegmentUris(chunkPlaylist(['x0.ts']))).toEqual(['x0.ts']);
  });

  it('assembles progressive (EVENT) and complete (VOD) playlists', () => {
    const progressive = assembleRenditionPlaylist({
      chunks: [
        { index: 0, content: chunkPlaylist(['c0-00000.ts', 'c0-00001.ts']) },
        { index: 1, content: chunkPlaylist(['c1-00000.ts']) },
      ],
      complete: false,
      encrypted: false,
    });
    expect(progressive).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
    expect(progressive).toContain('#EXT-X-DISCONTINUITY');
    expect(progressive).not.toContain('#EXT-X-ENDLIST');
    expect(progressive.indexOf('c0-00001.ts')).toBeLessThan(progressive.indexOf('c1-00000.ts'));

    const complete = assembleRenditionPlaylist({
      chunks: [{ index: 0, content: chunkPlaylist(['c0-00000.ts']) }],
      complete: true,
      encrypted: false,
    });
    expect(complete).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
    expect(complete).toContain('#EXT-X-ENDLIST');
  });

  it('emits AES-128 key lines when encrypted', () => {
    const withKey = assembleRenditionPlaylist({
      chunks: [
        {
          index: 0,
          content: chunkPlaylist(
            ['c0-00000.ts'],
            '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001',
          ),
        },
      ],
      complete: false,
      encrypted: true,
    });
    expect(withKey).toContain('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
    const fallback = assembleRenditionPlaylist({
      chunks: [{ index: 0, content: chunkPlaylist(['c0-00000.ts']) }],
      complete: false,
      encrypted: true,
    });
    expect(fallback).toContain('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
  });

  it('builds a master playlist from renditions', () => {
    const master = buildMasterPlaylist([
      { name: '360p', bandwidth: 800_000, width: 640, height: 360 },
      { name: '720p', bandwidth: 2_500_000, width: 1280, height: 720 },
    ]);
    expect(master).toContain('#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,NAME="360p"');
    expect(master).toContain('360p/index.m3u8');
    expect(master).toContain('720p/index.m3u8');
  });
});

describe('playback signing', () => {
  const secret = 'unit-test-signing-secret';
  const now = 1_800_000_000;
  const payload = { lid: 'lesson-1', iid: 'inst-1', uid: 'user-1', exp: now + 300 };

  it('signs and verifies playback tokens', () => {
    const token = signPlaybackToken(secret, payload);
    expect(verifyPlaybackToken(secret, token, now)).toEqual(payload);
    expect(verifyPlaybackToken(secret, undefined, now)).toBeNull();
    expect(verifyPlaybackToken('other-secret', token, now)).toBeNull();
    expect(verifyPlaybackToken(secret, `${token}x`, now)).toBeNull();
    expect(verifyPlaybackToken(secret, token, now + 300)).toBeNull();
  });

  it('signs and verifies per-URL signatures, rejecting tampering and expiry', () => {
    const exp = now + 60;
    const sig = signUrl(secret, { lessonId: 'l1', kind: 'segment', name: 'c0-00000.ts', exp });
    expect(
      verifyUrlSignature(
        secret,
        { lessonId: 'l1', kind: 'segment', name: 'c0-00000.ts', exp: String(exp), sig },
        now,
      ),
    ).toBe(true);
    expect(
      verifyUrlSignature(
        secret,
        { lessonId: 'l1', kind: 'segment', name: 'c0-00001.ts', exp: String(exp), sig },
        now,
      ),
    ).toBe(false);
    expect(
      verifyUrlSignature(
        secret,
        { lessonId: 'l1', kind: 'key', name: 'c0-00000.ts', exp: String(exp), sig },
        now,
      ),
    ).toBe(false);
    expect(
      verifyUrlSignature(
        secret,
        { lessonId: 'l1', kind: 'segment', name: 'c0-00000.ts', exp: String(exp), sig },
        exp,
      ),
    ).toBe(false);
    expect(signedQuery(secret, { lessonId: 'l1', kind: 'segment', name: 'c0-00000.ts', exp })).toBe(
      `exp=${exp}&sig=${sig}`,
    );
  });

  it('rewrites master playlist variant URIs to signed URLs', () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n360p/index.m3u8\n# comment\n720p/index.m3u8\n';
    const rewritten = rewriteMasterPlaylist(master, (rendition) => `exp=99&sig=sig-${rendition}`);
    expect(rewritten).toContain('360p/index.m3u8?exp=99&sig=sig-360p');
    expect(rewritten).toContain('720p/index.m3u8?exp=99&sig=sig-720p');
    expect(rewritten).toContain('# comment');
  });

  it('rewrites segment and key URIs in rendition playlists', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4.000,',
      'c0-00000.ts',
      '#EXTINF:4.000,',
      'https://evil.example/x.ts',
      '#EXTINF:4.000,',
      '../escape.ts',
    ].join('\n');
    const rewritten = rewriteRenditionPlaylist(playlist, {
      segment: (name) => `exp=1&sig=seg-${name}`,
      key: () => 'exp=1&sig=key',
    });
    expect(rewritten).toContain('URI="key.bin?exp=1&sig=key"');
    expect(rewritten).toContain('c0-00000.ts?exp=1&sig=seg-c0-00000.ts');
    expect(rewritten).toContain('https://evil.example/x.ts');
    expect(rewritten).toContain('../escape.ts');
  });
});

describe('error classification and backoff', () => {
  it('distinguishes permanent from retryable errors', () => {
    const permanent = new PermanentVideoError('invalid_media', 'corrupt file');
    const retryable = new RetryableVideoError('ffmpeg_timeout', 'timed out');
    expect(isPermanentVideoError(permanent)).toBe(true);
    expect(isPermanentVideoError(retryable)).toBe(false);
    expect(isPermanentVideoError({ name: 'UnrecoverableError' })).toBe(true);
    expect(isPermanentVideoError({ permanent: true })).toBe(true);
    expect(isPermanentVideoError(new Error('boom'))).toBe(false);
    expect(errorCodeOf(permanent)).toBe('invalid_media');
    expect(errorCodeOf(retryable)).toBe('ffmpeg_timeout');
    expect(errorCodeOf(new Error('x'), 'ffprobe_failed')).toBe('ffprobe_failed');
    expect(errorMessageOf(new Error('x'.repeat(2000)))).toHaveLength(1000);
  });

  it('computes exponential backoff with bounded jitter', () => {
    expect(computeBackoffMs(1, 5_000, 0)).toBe(5_000);
    expect(computeBackoffMs(3, 5_000, 0)).toBe(20_000);
    expect(computeBackoffMs(2, 5_000, 0.2, () => 0)).toBe(8_000);
    expect(computeBackoffMs(2, 5_000, 0.2, () => 1)).toBe(10_000);
    expect(computeBackoffMs(2, 5_000, 5, () => 0.5)).toBe(5_000);
  });
});

describe('lesson state machine and job ids', () => {
  it('allows the documented lifecycle and rejects invalid jumps', () => {
    expect(canTransitionLesson('uploading', 'quarantined')).toBe(true);
    expect(canTransitionLesson('quarantined', 'processing')).toBe(true);
    expect(canTransitionLesson('processing', 'playable')).toBe(true);
    expect(canTransitionLesson('playable', 'ready')).toBe(true);
    expect(canTransitionLesson('failed', 'processing')).toBe(true);
    expect(canTransitionLesson('uploading', 'ready')).toBe(false);
    expect(canTransitionLesson('infected', 'processing')).toBe(false);
    expect(canTransitionLesson('ready', 'ready')).toBe(true);
    expect(() => assertLessonTransition('ready', 'uploading')).toThrow(/Invalid lesson state transition/);
    expect(isPlayableStatus('playable')).toBe(true);
    expect(isPlayableStatus('ready')).toBe(true);
    expect(isPlayableStatus('processing')).toBe(false);
  });

  it('builds BullMQ-safe idempotent job ids from the logical transcode key', () => {
    const logical = transcodeLogicalKey('asset-1', 3, '360p');
    expect(logical).toBe('transcode:asset-1:3:360p');
    const jobId = transcodeJobId('asset-1', 3, '360p');
    expect(jobId).not.toContain(':');
    expect(jobId).toBe('transcode-asset-1-3-360p');
  });
});
