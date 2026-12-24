import type { RenditionName } from '@learnloop/db';

/**
 * Phase 3 (Modules 2 & 3) queue names, job names, rendition ladder, deterministic
 * job ids and storage key helpers. Kept free of Nest/Drizzle imports so pure
 * helpers can be unit-tested without a database.
 */

export const VIDEO_QUEUES = ['media', 'transcribe', 'grading', 'ai', 'pdf', 'notify', 'io'] as const;
export type VideoQueueName = (typeof VIDEO_QUEUES)[number];

export const MEDIA_QUEUE_NAME = 'media';
export const TRANSCRIBE_QUEUE_NAME = 'transcribe';
export const IO_QUEUE_NAME = 'io';
export const NOTIFY_QUEUE_NAME = 'notify';

export const VIDEO_JOB_NAMES = {
  probe: 'probe-lesson',
  transcodeChunk: 'transcode-chunk',
  finalizeRendition: 'finalize-rendition',
  poster: 'poster',
  sprite: 'sprite',
  extractAudio: 'extract-audio',
  transcribe: 'transcribe-lesson',
  finalizeLesson: 'finalize-lesson',
} as const;

export type VideoJobName = (typeof VIDEO_JOB_NAMES)[keyof typeof VIDEO_JOB_NAMES];

export interface VideoJobBase {
  institutionId: string;
  lessonId: string;
  assetId: string;
  correlationId?: string;
}

export interface ProbeJobData extends VideoJobBase {}
export interface FinalizeLessonJobData extends VideoJobBase {}
export interface PosterJobData extends VideoJobBase {}
export interface SpriteJobData extends VideoJobBase {}
export interface ExtractAudioJobData extends VideoJobBase {}
export interface TranscribeJobData extends VideoJobBase {}
export interface RenditionJobData extends VideoJobBase {
  rendition: RenditionName;
}
export interface ChunkJobData extends VideoJobBase {
  rendition: RenditionName;
  chunkIndex: number;
}

export interface RenditionSpec {
  name: RenditionName;
  height: number;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
}

/** 4-rung HLS ladder (FR-3.2). Width is derived from the probed aspect ratio. */
export const RENDITION_LADDER: Record<RenditionName, RenditionSpec> = {
  '240p': { name: '240p', height: 240, videoBitrateKbps: 350, audioBitrateKbps: 64 },
  '360p': { name: '360p', height: 360, videoBitrateKbps: 800, audioBitrateKbps: 96 },
  '720p': { name: '720p', height: 720, videoBitrateKbps: 2200, audioBitrateKbps: 128 },
  '1080p': { name: '1080p', height: 1080, videoBitrateKbps: 4200, audioBitrateKbps: 160 },
};

export const ALL_RENDITIONS: RenditionName[] = ['240p', '360p', '720p', '1080p'];

export function isRenditionName(value: string): value is RenditionName {
  return (ALL_RENDITIONS as string[]).includes(value);
}

/** Parses HLS_RENDITIONS (comma separated) and fails closed on unknown rungs. */
export function parseRenditionSetting(raw: string | undefined): RenditionName[] {
  if (!raw || !raw.trim()) return [...ALL_RENDITIONS];
  const names = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (names.length === 0) return [...ALL_RENDITIONS];
  const unique: RenditionName[] = [];
  for (const name of names) {
    if (!isRenditionName(name)) {
      throw new Error(`Unknown rendition "${name}" in HLS_RENDITIONS`);
    }
    if (!unique.includes(name)) unique.push(name);
  }
  return ALL_RENDITIONS.filter((name) => unique.includes(name));
}

/**
 * Picks the rungs to encode for a source: never upscale above source height, and
 * always include at least one rung (the smallest configured rung) for tiny clips.
 */
export function selectRenditions(
  sourceHeight: number | null | undefined,
  configured: RenditionName[] = ALL_RENDITIONS,
): RenditionSpec[] {
  const ordered = ALL_RENDITIONS.filter((name) => configured.includes(name));
  const list = ordered.length > 0 ? ordered : [...ALL_RENDITIONS];
  const source = typeof sourceHeight === 'number' && sourceHeight > 0 ? sourceHeight : 1080;
  const eligible = list.filter((name) => RENDITION_LADDER[name].height <= source);
  const picked = eligible.length > 0 ? eligible : [list[0]];
  return picked.map((name) => RENDITION_LADDER[name]);
}

/** Progressive publication rung: 360p when available, else the lowest rung. */
export function progressiveRenditionName(renditions: RenditionSpec[]): RenditionName {
  if (renditions.some((spec) => spec.name === '360p')) return '360p';
  const sorted = [...renditions].sort((a, b) => a.height - b.height);
  return (sorted[0]?.name ?? '360p') as RenditionName;
}

/** Aspect-preserving even width for a target height. */
export function renditionWidth(sourceWidth: number, sourceHeight: number, targetHeight: number): number {
  const ratio = sourceHeight > 0 ? sourceWidth / sourceHeight : 16 / 9;
  const raw = Math.round(targetHeight * ratio);
  return Math.max(2, raw % 2 === 0 ? raw : raw + 1);
}

export function renditionBandwidth(spec: RenditionSpec): number {
  // Video + audio + ~12% container overhead, rounded to kbps.
  return Math.round((spec.videoBitrateKbps + spec.audioBitrateKbps) * 1120);
}

/** BullMQ priority (lower number = higher priority) from the institution plan. */
export function planPriority(plan: string | null | undefined): number {
  switch (plan) {
    case 'enterprise':
      return 1;
    case 'growth':
      return 5;
    default:
      return 10;
  }
}

export interface ProgressEvent {
  lessonId: string;
  institutionId: string;
  stage: string;
  percent: number;
  correlationId?: string;
  at: string;
}

// --- Deterministic job ids (idempotent retries / crash resume) -----------------

export function probeJobId(assetId: string): string {
  return `probe-${assetId}`;
}

export function transcodeJobId(assetId: string, chunkIndex: number, rendition: RenditionName): string {
  return `transcode-${assetId}-${chunkIndex}-${rendition}`;
}

export function renditionJobId(assetId: string, rendition: RenditionName): string {
  return `rendition-${assetId}-${rendition}`;
}

export function posterJobId(assetId: string): string {
  return `poster-${assetId}`;
}

export function spriteJobId(assetId: string): string {
  return `sprite-${assetId}`;
}

export function audioJobId(assetId: string): string {
  return `audio-${assetId}`;
}

export function transcribeJobId(assetId: string): string {
  return `transcribe-${assetId}`;
}

export function finalizeLessonJobId(assetId: string): string {
  return `finalize-${assetId}`;
}

/**
 * Logical idempotency key used in audit logs/docs. BullMQ forbids `:` in custom
 * job ids, so the queue job id is the dash-separated equivalent above.
 */
export function transcodeLogicalKey(assetId: string, chunkIndex: number, rendition: RenditionName): string {
  return `transcode:${assetId}:${chunkIndex}:${rendition}`;
}

// --- Storage key layout --------------------------------------------------------

export function lessonMediaPrefix(institutionId: string, lessonId: string): string {
  return `media/${institutionId}/${lessonId}`;
}

export function lessonMasterKey(institutionId: string, lessonId: string): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/master.m3u8`;
}

export function renditionPlaylistKey(
  institutionId: string,
  lessonId: string,
  rendition: RenditionName,
): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/${rendition}/index.m3u8`;
}

export function renditionSegmentKey(
  institutionId: string,
  lessonId: string,
  rendition: RenditionName,
  segmentName: string,
): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/${rendition}/${segmentName}`;
}

export function chunkPlaylistKey(
  institutionId: string,
  lessonId: string,
  rendition: RenditionName,
  chunkIndex: number,
): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/chunks/${rendition}/${chunkIndex}.m3u8`;
}

export function posterKey(institutionId: string, lessonId: string): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/poster.jpg`;
}

export function spriteKey(institutionId: string, lessonId: string): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/sprite.jpg`;
}

export function captionsKey(institutionId: string, lessonId: string, language = 'en'): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/captions/${language}.vtt`;
}

export function extractedAudioKey(institutionId: string, lessonId: string): string {
  return `${lessonMediaPrefix(institutionId, lessonId)}/audio/source.wav`;
}

export function chunkTempPrefix(institutionId: string, lessonId: string, attemptId: string): string {
  return `tmp/media/${institutionId}/${lessonId}/${attemptId}`;
}

/** Allowed extensions for video lesson uploads. */
export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv'] as const;

/** Redis keys/channels for progress fan-out (Phase 6 gateway subscribes). */
export function progressChannel(lessonId: string): string {
  return `learnloop:video:progress:${lessonId}`;
}

export function progressLatestKey(lessonId: string): string {
  return `learnloop:video:progress:latest:${lessonId}`;
}

export function progressEventsKey(lessonId: string): string {
  return `learnloop:video:progress:events:${lessonId}`;
}

export function tenantLeaseKey(institutionId: string): string {
  return `learnloop:video:tenant:${institutionId}:active`;
}
