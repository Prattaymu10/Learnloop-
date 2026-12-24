/**
 * Job error classification for the media pipeline.
 *
 * Retryable errors (network hiccups, ffmpeg timeouts, worker restarts, Whisper
 * 5xx) are left to BullMQ's exponential backoff with jitter. Permanent errors
 * are wrapped in BullMQ's `UnrecoverableError` so the queue does not waste CPU
 * retrying corrupt media or invalid configuration; the lesson is marked failed
 * and appears on the admin "Processing issues" page.
 */

export type VideoErrorCode =
  | 'invalid_media'
  | 'no_video_stream'
  | 'unsupported_media'
  | 'ffmpeg_failed'
  | 'ffmpeg_timeout'
  | 'ffmpeg_unavailable'
  | 'ffprobe_failed'
  | 'storage_error'
  | 'transcode_failed'
  | 'transcription_failed'
  | 'artifact_failed'
  | 'upload_rejected'
  | 'discarded'
  | 'unknown';

export class PermanentVideoError extends Error {
  readonly permanent = true;
  constructor(
    readonly code: VideoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PermanentVideoError';
  }
}

export class RetryableVideoError extends Error {
  readonly permanent = false;
  constructor(
    readonly code: VideoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RetryableVideoError';
  }
}

export function isPermanentVideoError(error: unknown): boolean {
  if (error instanceof PermanentVideoError) return true;
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; permanent?: unknown };
    if (record.name === 'UnrecoverableError') return true;
    if (record.permanent === true) return true;
  }
  return false;
}

export function errorCodeOf(error: unknown, fallback: VideoErrorCode = 'unknown'): VideoErrorCode {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    const code = (error as { code: string }).code;
    if (
      [
        'invalid_media',
        'no_video_stream',
        'unsupported_media',
        'ffmpeg_failed',
        'ffmpeg_timeout',
        'ffmpeg_unavailable',
        'ffprobe_failed',
        'storage_error',
        'transcode_failed',
        'transcription_failed',
        'artifact_failed',
        'upload_rejected',
        'discarded',
      ].includes(code)
    ) {
      return code as VideoErrorCode;
    }
  }
  return fallback;
}

export function errorMessageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 1000);
}

/**
 * Pure backoff calculator mirroring BullMQ's exponential+jitter strategy, used
 * for tests and documentation of the retry policy. BullMQ itself applies the
 * configured `backoff: { type: 'exponential', delay, jitter }` per job.
 */
export function computeBackoffMs(
  attempt: number,
  baseDelayMs: number,
  jitter: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const maxDelay = baseDelayMs * 2 ** (safeAttempt - 1);
  const clampedJitter = Math.min(1, Math.max(0, jitter));
  if (clampedJitter === 0) return Math.floor(maxDelay);
  const minDelay = maxDelay * (1 - clampedJitter);
  return Math.floor(random() * maxDelay * clampedJitter + minDelay);
}
