/**
 * Pure media-pipeline utilities (unit-tested without FFmpeg/Postgres/Redis):
 *  - GOP-aligned chunk boundary selection
 *  - ffmpeg `-progress pipe:1` parsing
 *  - WebVTT caption generation and parsing
 *  - M3U8 playlist parsing/assembly/rewriting helpers
 */

export interface ChunkBoundary {
  index: number;
  startMs: number;
  endMs: number;
}

export interface PlaylistSegment {
  duration: number;
  uri: string;
}

export interface ParsedChunkPlaylist {
  targetDuration: number;
  mediaSequence: number;
  segments: PlaylistSegment[];
  keyLines: string[];
  discontinuity: boolean;
}

/**
 * Splits a video at keyframe timestamps so each chunk starts on a GOP boundary
 * (FR-3.1). A boundary is placed at the first keyframe at/after `targetMs`
 * since the previous cut; a tiny trailing chunk (< 25% target) is merged into
 * the previous chunk.
 */
export function computeChunkBoundaries(
  durationMs: number,
  keyframeTimesSeconds: number[],
  targetMs: number,
): ChunkBoundary[] {
  const total = Math.max(1, Math.floor(durationMs));
  const target = Math.max(250, Math.floor(targetMs));
  const cuts: number[] = [0];
  const keyframes = [...keyframeTimesSeconds]
    .filter((value) => Number.isFinite(value) && value >= 0)
    .map((value) => Math.round(value * 1000))
    .filter((ms) => ms > 0 && ms < total)
    .sort((a, b) => a - b);
  const unique = keyframes.filter((ms, index) => index === 0 || ms !== keyframes[index - 1]);

  let last = 0;
  for (const ms of unique) {
    if (ms - last >= target) {
      cuts.push(ms);
      last = ms;
    }
  }
  if (cuts.length > 1) {
    const lastCut = cuts[cuts.length - 1];
    if (total - lastCut < target * 0.25) {
      cuts.pop();
    }
  }
  const boundaries: ChunkBoundary[] = [];
  for (let i = 0; i < cuts.length; i += 1) {
    const startMs = cuts[i];
    const endMs = i === cuts.length - 1 ? total : cuts[i + 1];
    if (endMs > startMs) {
      boundaries.push({ index: i, startMs, endMs });
    }
  }
  if (boundaries.length === 0) {
    boundaries.push({ index: 0, startMs: 0, endMs: total });
  }
  return boundaries;
}

/** Parses ffmpeg `-progress pipe:1` key=value output into a completion ratio. */
export function parseProgressPercent(line: string, durationMs: number): number | null {
  if (!durationMs || durationMs <= 0) return null;
  const match = /^(out_time_us|out_time_ms)=(\d+)$/.exec(line.trim());
  if (!match) return null;
  // Both keys are microseconds in ffmpeg's progress protocol.
  const microseconds = Number(match[2]);
  if (!Number.isFinite(microseconds)) return null;
  const percent = (microseconds / 1000 / durationMs) * 100;
  return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
}

// --- WebVTT --------------------------------------------------------------------

export interface TranscriptSegmentInput {
  start: number;
  end: number;
  text: string;
}

export function formatVttTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function buildVtt(segments: TranscriptSegmentInput[]): string {
  const lines = ['WEBVTT', ''];
  for (const segment of segments) {
    const start = formatVttTimestamp(segment.start);
    const end = formatVttTimestamp(Math.max(segment.end, segment.start + 0.1));
    lines.push(`${start} --> ${end}`);
    lines.push(segment.text.replace(/\r?\n/g, ' ').replace(/-->/g, '->').trim() || '...');
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Tolerant VTT parser used when an ASR server returns VTT instead of JSON. */
export function parseVtt(vtt: string): TranscriptSegmentInput[] {
  const blocks = vtt.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const segments: TranscriptSegmentInput[] = [];
  const timePattern = /^((?:\d{2}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{2}:)?\d{2}:\d{2}\.\d{3})/;
  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trim());
    const timeIndex = lines.findIndex((line) => timePattern.test(line));
    if (timeIndex < 0) continue;
    const match = timePattern.exec(lines[timeIndex]);
    if (!match) continue;
    const text = lines.slice(timeIndex + 1).join(' ').trim();
    if (!text) continue;
    segments.push({ start: parseVttTime(match[1]), end: parseVttTime(match[2]), text });
  }
  return segments;
}

export function parseVttTime(value: string): number {
  const parts = value.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

// --- M3U8 helpers --------------------------------------------------------------

export function parseChunkPlaylist(content: string): ParsedChunkPlaylist {
  const lines = content.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim());
  let targetDuration = 4;
  let mediaSequence = 0;
  let pendingDuration: number | null = null;
  const segments: PlaylistSegment[] = [];
  const keyLines: string[] = [];
  let discontinuity = false;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.split(':')[1]) || targetDuration;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      keyLines.push(line);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number.parseFloat(line.slice('#EXTINF:'.length));
    } else if (line && !line.startsWith('#') && pendingDuration !== null) {
      segments.push({ duration: pendingDuration, uri: line });
      pendingDuration = null;
    }
  }
  return { targetDuration, mediaSequence, segments, keyLines, discontinuity };
}

export interface AssemblePlaylistInput {
  chunks: Array<{ index: number; content: string }>;
  complete: boolean;
  encrypted: boolean;
}

/**
 * Assembles chunk playlists into a single VOD/EVENT rendition playlist.
 * Chunks are expected in ascending order and must be contiguous; the caller
 * enforces contiguity for progressive publication. `#EXT-X-DISCONTINUITY` is
 * inserted between chunks because each chunk is encoded with independent
 * timestamps (accurate `-ss` seek).
 */
export function assembleRenditionPlaylist(input: AssemblePlaylistInput): string {
  const parsed = input.chunks.map((chunk) => ({
    index: chunk.index,
    playlist: parseChunkPlaylist(chunk.content),
  }));
  const maxTarget = Math.max(
    2,
    ...parsed.map((entry) =>
      Math.ceil(
        entry.playlist.targetDuration ||
          Math.max(0, ...entry.playlist.segments.map((segment) => segment.duration)),
      ),
    ),
  );
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${maxTarget}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    input.complete ? '#EXT-X-PLAYLIST-TYPE:VOD' : '#EXT-X-PLAYLIST-TYPE:EVENT',
  ];
  let first = true;
  for (const entry of parsed) {
    if (!first) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    if (input.encrypted && entry.playlist.keyLines.length > 0) {
      // Emit the key line before the first segment of each chunk; per-chunk IV
      // is embedded by ffmpeg from the key-info file.
      lines.push(entry.playlist.keyLines[0]);
    } else if (input.encrypted && first) {
      lines.push('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
    }
    for (const segment of entry.playlist.segments) {
      lines.push(`#EXTINF:${segment.duration.toFixed(3)},`);
      lines.push(segment.uri);
    }
    first = false;
  }
  if (input.complete) {
    lines.push('#EXT-X-ENDLIST');
  }
  return `${lines.join('\n')}\n`;
}

/** Builds the master playlist from ready/available renditions (ordered ladder). */
export function buildMasterPlaylist(
  renditions: Array<{ name: string; bandwidth: number; width: number; height: number }>,
): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const rendition of renditions) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${rendition.bandwidth},RESOLUTION=${rendition.width}x${rendition.height},NAME="${rendition.name}"`,
    );
    lines.push(`${rendition.name}/index.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}

/** Extracts segment URIs referenced by a chunk/rendition playlist. */
export function playlistSegmentUris(content: string): string[] {
  return parseChunkPlaylist(content).segments.map((segment) => segment.uri);
}
