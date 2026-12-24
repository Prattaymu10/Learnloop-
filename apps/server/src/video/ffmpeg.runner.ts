import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { resolveWorkspaceRoot } from '../storage/storage.service';
import { parseProgressPercent } from './video.utils';
import { PermanentVideoError, RetryableVideoError } from './video.errors';

export interface RunFfmpegOptions {
  args: string[];
  timeoutMs: number;
  /** When set, `-progress pipe:1` lines are parsed against this duration. */
  durationMs?: number;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface ProbeStream {
  codecType: string;
  codecName: string | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  durationSeconds: number | null;
  sampleRate: number | null;
  channels: number | null;
}

export interface ProbeResult {
  durationSeconds: number;
  sizeBytes: number | null;
  formatName: string | null;
  bitRate: number | null;
  video: ProbeStream | null;
  audio: ProbeStream | null;
  raw: Record<string, unknown>;
}

const MAX_STDERR = 64 * 1024;

function parseFrameRate(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const [numRaw, denRaw] = value.split('/');
  const num = Number(numRaw);
  const den = denRaw === undefined ? 1 : Number(denRaw);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  return num / den;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Child-process wrapper around FFmpeg/FFprobe (FR-3.1, FR-3.13).
 *
 * Every invocation is bounded by a timeout, captures stderr (bounded tail) for
 * diagnostics, optionally parses `-progress pipe:1`, and is killed cleanly on
 * timeout/abort (SIGTERM, escalating to SIGKILL after a short grace period).
 */
@Injectable()
export class FfmpegRunner {
  private readonly logger = new Logger(FfmpegRunner.name);
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  private readonly probeTimeoutMs: number;

  constructor(config: ConfigService<Env, true>) {
    this.ffmpeg = this.resolveBinary(config.get('FFMPEG_PATH', { infer: true }), 'ffmpeg');
    this.ffprobe = this.resolveBinary(config.get('FFPROBE_PATH', { infer: true }), 'ffprobe');
    this.probeTimeoutMs = config.get('FFMPEG_PROBE_TIMEOUT_MS', { infer: true });
  }

  get paths(): { ffmpeg: string; ffprobe: string } {
    return { ffmpeg: this.ffmpeg, ffprobe: this.ffprobe };
  }

  private resolveBinary(configured: string, name: 'ffmpeg' | 'ffprobe'): string {
    const executable = process.platform === 'win32' ? `${name}.exe` : name;
    const workspaceRoot = resolveWorkspaceRoot();
    const local = path.join(
      workspaceRoot,
      'infra',
      'data',
      'tools',
      'ffmpeg',
      'ffmpeg-master-latest-win64-gpl',
      'bin',
      executable,
    );
    // Explicit path (absolute or workspace-relative).
    if (configured.includes('/') || configured.includes('\\')) {
      const candidate = path.isAbsolute(configured)
        ? configured
        : path.resolve(workspaceRoot, configured);
      return existsSync(candidate) ? candidate : configured;
    }
    if (configured !== name && configured !== executable) {
      return configured;
    }
    if (existsSync(local)) return local;
    return configured;
  }

  private spawnAndCollect(
    binary: string,
    args: string[],
    options: {
      timeoutMs: number;
      durationMs?: number;
      onProgress?: (percent: number) => void;
      signal?: AbortSignal;
      label: string;
    },
  ): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stdoutBuffer = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killTimer: NodeJS.Timeout | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        options.signal?.removeEventListener('abort', onAbort);
      };

      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const finish = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ stdout, stderr });
      };

      const terminate = (): void => {
        if (child.exitCode !== null || child.killed) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // Process may have already exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }, 2_000);
        killTimer.unref?.();
      };

      const onAbort = (): void => {
        aborted = true;
        terminate();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs);
      timeoutTimer.unref?.();

      child.once('error', (error: NodeJS.ErrnoException) => {
        const code = error.code;
        if (code === 'ENOENT') {
          fail(new RetryableVideoError('ffmpeg_unavailable', `${options.label} binary not found: ${binary}`));
          return;
        }
        fail(new RetryableVideoError('ffmpeg_unavailable', `${options.label} spawn failed: ${error.message}`));
      });

      child.stdout?.on('data', (raw: Buffer) => {
        const text = raw.toString('utf8');
        stdout += text;
        if (stdout.length > MAX_STDERR) stdout = stdout.slice(-MAX_STDERR);
        if (options.onProgress && options.durationMs) {
          stdoutBuffer += text;
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop() ?? '';
          for (const line of lines) {
            const percent = parseProgressPercent(line, options.durationMs);
            if (percent !== null) options.onProgress(percent);
          }
        }
      });

      child.stderr?.on('data', (raw: Buffer) => {
        stderr += raw.toString('utf8');
        if (stderr.length > MAX_STDERR) stderr = stderr.slice(-MAX_STDERR);
      });

      child.once('close', (code, signal) => {
        if (timedOut) {
          fail(
            new RetryableVideoError(
              'ffmpeg_timeout',
              `${options.label} timed out after ${options.timeoutMs} ms`,
            ),
          );
          return;
        }
        if (aborted) {
          fail(new RetryableVideoError('ffmpeg_failed', `${options.label} aborted`));
          return;
        }
        if (code === 0) {
          // FFmpeg occasionally exits 0 after a muxer/crypto error while
          // leaving a truncated playlist behind; all our invocations use
          // error-only logging, so any reported task/mux failure is fatal.
          if (/Task finished with error|Error muxing|Failed to open file|Error setting option/i.test(stderr)) {
            const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
            fail(
              new RetryableVideoError(
                'ffmpeg_failed',
                `${options.label} reported an error despite exit code 0: ${tail}`,
              ),
            );
            return;
          }
          finish();
          return;
        }
        const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
        reject(
          new Error(
            `${options.label} exited with code ${code ?? 'null'} signal ${signal ?? 'none'}${
              tail ? `: ${tail}` : ''
            }`,
          ),
        );
      });
    });
  }

  async probe(filePath: string): Promise<ProbeResult> {
    const args = [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];
    let result: RunResult;
    try {
      result = await this.spawnAndCollect(this.ffprobe, args, {
        timeoutMs: this.probeTimeoutMs,
        label: 'ffprobe',
      });
    } catch (error) {
      if (error instanceof RetryableVideoError) throw error;
      throw new PermanentVideoError(
        'invalid_media',
        `ffprobe could not read the media: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      throw new PermanentVideoError('invalid_media', 'ffprobe returned invalid JSON');
    }
    const format = (parsed.format ?? {}) as Record<string, unknown>;
    const streams = Array.isArray(parsed.streams) ? (parsed.streams as Array<Record<string, unknown>>) : [];
    const mapStream = (stream: Record<string, unknown>): ProbeStream => ({
      codecType: String(stream.codec_type ?? ''),
      codecName: typeof stream.codec_name === 'string' ? stream.codec_name : null,
      width: toNumber(stream.width),
      height: toNumber(stream.height),
      frameRate: parseFrameRate(stream.avg_frame_rate ?? stream.r_frame_rate),
      durationSeconds: toNumber(stream.duration),
      sampleRate: toNumber(stream.sample_rate),
      channels: toNumber(stream.channels),
    });
    const videoStream = streams.find((stream) => stream.codec_type === 'video');
    const audioStream = streams.find((stream) => stream.codec_type === 'audio');
    const duration =
      toNumber(format.duration) ??
      (videoStream ? toNumber(videoStream.duration) : null) ??
      (audioStream ? toNumber(audioStream.duration) : null);
    if (!videoStream || !duration || duration <= 0) {
      throw new PermanentVideoError('no_video_stream', 'The file does not contain a playable video stream');
    }
    return {
      durationSeconds: duration,
      sizeBytes: toNumber(format.size),
      formatName: typeof format.format_name === 'string' ? format.format_name : null,
      bitRate: toNumber(format.bit_rate),
      video: mapStream(videoStream),
      audio: audioStream ? mapStream(audioStream) : null,
      raw: parsed,
    };
  }

  /** Keyframe presentation timestamps (seconds) used for GOP-aligned chunking. */
  async keyframeTimes(filePath: string, timeoutMs: number): Promise<number[]> {
    try {
      const result = await this.spawnAndCollect(
        this.ffprobe,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-skip_frame',
          'nokey',
          '-show_entries',
          'frame=pts_time',
          '-of',
          'csv=p=0',
          filePath,
        ],
        { timeoutMs, label: 'ffprobe-keyframes' },
      );
      return result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/,$/, ''))
        .map((line) => Number.parseFloat(line))
        .filter((value) => Number.isFinite(value) && value >= 0);
    } catch (error) {
      this.logger.debug(
        `Keyframe probe failed (${error instanceof Error ? error.message : String(error)}); using fixed chunks`,
      );
      return [];
    }
  }

  async run(options: RunFfmpegOptions): Promise<RunResult> {
    try {
      return await this.spawnAndCollect(this.ffmpeg, options.args, {
        timeoutMs: options.timeoutMs,
        durationMs: options.durationMs,
        onProgress: options.onProgress,
        signal: options.signal,
        label: 'ffmpeg',
      });
    } catch (error) {
      if (error instanceof RetryableVideoError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // Corruption/unsupported-input failures are permanent; transient I/O or
      // filter errors are retryable so BullMQ backoff can recover a busy host.
      if (
        /invalid data|moov atom not found|could not find codec parameters|unsupported codec|no such file|does not contain any stream|error opening input/i.test(
          message,
        )
      ) {
        throw new PermanentVideoError('invalid_media', message);
      }
      throw new RetryableVideoError('transcode_failed', message);
    }
  }
}
