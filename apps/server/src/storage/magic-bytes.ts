import type { UploadContext } from '@learnloop/db';

/**
 * Magic-byte allowlist per upload context (Phase 2, Module 2).
 *
 * Client-provided MIME types are never trusted: the file extension selects the
 * expected signature and the first bytes must match it. PDF, PNG, JPEG and
 * WebP have distinct signatures; DOCX/PPTX are ZIP containers, so both require
 * the ZIP signature and the extension pins the OOXML content type.
 */

export interface MagicRule {
  extension: string;
  mimeType: string;
  description: string;
  matches: (head: Buffer) => boolean;
}

function startsWith(head: Buffer, bytes: number[]): boolean {
  if (head.length < bytes.length) return false;
  return bytes.every((value, index) => head[index] === value);
}

function isZip(head: Buffer): boolean {
  return startsWith(head, [0x50, 0x4b, 0x03, 0x04]);
}

function isJpeg(head: Buffer): boolean {
  return startsWith(head, [0xff, 0xd8, 0xff]);
}

function isWebp(head: Buffer): boolean {
  return (
    head.length >= 12 &&
    head.subarray(0, 4).toString('ascii') === 'RIFF' &&
    head.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

export const MAGIC_RULES: Record<string, MagicRule> = {
  pdf: {
    extension: 'pdf',
    mimeType: 'application/pdf',
    description: 'PDF document',
    matches: (head) => head.subarray(0, 5).toString('ascii') === '%PDF-',
  },
  docx: {
    extension: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    description: 'Word document (OOXML)',
    matches: isZip,
  },
  pptx: {
    extension: 'pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    description: 'PowerPoint presentation (OOXML)',
    matches: isZip,
  },
  png: {
    extension: 'png',
    mimeType: 'image/png',
    description: 'PNG image',
    matches: (head) => startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  jpg: {
    extension: 'jpg',
    mimeType: 'image/jpeg',
    description: 'JPEG image',
    matches: isJpeg,
  },
  jpeg: {
    extension: 'jpg',
    mimeType: 'image/jpeg',
    description: 'JPEG image',
    matches: isJpeg,
  },
  webp: {
    extension: 'webp',
    mimeType: 'image/webp',
    description: 'WebP image',
    matches: isWebp,
  },
  mp4: {
    extension: 'mp4',
    mimeType: 'video/mp4',
    description: 'MP4 video',
    matches: isIsoBmff,
  },
  mov: {
    extension: 'mov',
    mimeType: 'video/quicktime',
    description: 'MOV video',
    matches: isIsoBmff,
  },
  mkv: {
    extension: 'mkv',
    mimeType: 'video/x-matroska',
    description: 'Matroska video',
    matches: (head) => startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]),
  },
};

/** ISO Base Media File Format (MP4/MOV): `ftyp` box starts at byte offset 4. */
function isIsoBmff(head: Buffer): boolean {
  return head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp';
}

export interface UploadContextPolicy {
  maxBytes: number;
  allowedExtensions: string[];
  description: string;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const UPLOAD_CONTEXT_POLICIES: Record<UploadContext, UploadContextPolicy> = {
  lesson: {
    maxBytes: 4 * GiB,
    allowedExtensions: ['mp4', 'mov', 'mkv', 'pdf', 'docx', 'pptx'],
    description: 'MP4, MOV, MKV, PDF, DOCX or PPTX up to 4 GB',
  },
  submission: {
    maxBytes: 1 * GiB,
    allowedExtensions: ['pdf', 'docx', 'png', 'jpg', 'jpeg'],
    description: 'PDF, DOCX, PNG or JPEG up to 1 GB',
  },
  avatar: {
    maxBytes: 5 * MiB,
    allowedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    description: 'PNG, JPEG or WebP up to 5 MB',
  },
};

export interface DetectedFileType {
  extension: string;
  mimeType: string;
  description: string;
}

export class UnsupportedUploadTypeError extends Error {
  readonly code = 'unsupported_file_type';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedUploadTypeError';
  }
}

/** Extracts the lower-case extension without the dot, or an empty string. */
export function fileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** Validates extension + magic bytes for a context and returns the trusted type. */
export function detectAllowedFileType(
  context: UploadContext,
  filename: string,
  head: Buffer,
): DetectedFileType {
  const policy = UPLOAD_CONTEXT_POLICIES[context];
  const extension = fileExtension(filename);
  if (!extension || !policy.allowedExtensions.includes(extension)) {
    throw new UnsupportedUploadTypeError(
      `Unsupported file type for ${context}. Allowed: ${policy.description}.`,
    );
  }
  const rule = MAGIC_RULES[extension];
  if (!rule || !rule.matches(head)) {
    throw new UnsupportedUploadTypeError(
      `File contents do not match the .${extension} extension. Allowed: ${policy.description}.`,
    );
  }
  return { extension: rule.extension, mimeType: rule.mimeType, description: rule.description };
}

export interface SizeValidationResult {
  ok: boolean;
  message?: string;
}

export function validateUploadSize(context: UploadContext, sizeBytes: number): SizeValidationResult {
  const policy = UPLOAD_CONTEXT_POLICIES[context];
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, message: 'File size must be a positive integer number of bytes.' };
  }
  if (sizeBytes > policy.maxBytes) {
    return {
      ok: false,
      message: `File is too large for ${context}; maximum is ${policy.maxBytes} bytes (${policy.description}).`,
    };
  }
  return { ok: true };
}

/** Guards against oversized uploads even when a client lies about sizeBytes. */
export function maxUploadBytesFor(context: UploadContext): number {
  return UPLOAD_CONTEXT_POLICIES[context].maxBytes;
}
