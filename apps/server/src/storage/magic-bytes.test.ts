import { describe, expect, it } from 'vitest';
import {
  detectAllowedFileType,
  fileExtension,
  maxUploadBytesFor,
  UnsupportedUploadTypeError,
  UPLOAD_CONTEXT_POLICIES,
  validateUploadSize,
} from './magic-bytes';

const PDF = Buffer.from('%PDF-1.7\n', 'ascii');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii')]);
const NOT_WEBP = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('AVI ', 'ascii')]);
const TEXT = Buffer.from('this is definitely not a pdf', 'utf8');
const MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(8)]);
const MOV = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x14]), Buffer.from('ftypqt  ', 'ascii'), Buffer.alloc(8)]);
const MKV = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);

describe('magic-byte allowlist table', () => {
  // [context, filename, head, expected mime or null when rejected]
  const cases: Array<[string, 'lesson' | 'submission' | 'avatar', string, Buffer, string | null]> = [
    ['lesson pdf', 'lesson', 'notes.pdf', PDF, 'application/pdf'],
    ['lesson docx', 'lesson', 'notes.docx', ZIP, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['lesson pptx', 'lesson', 'slides.pptx', ZIP, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['lesson mp4', 'lesson', 'lecture.mp4', MP4, 'video/mp4'],
    ['lesson mov', 'lesson', 'lecture.mov', MOV, 'video/quicktime'],
    ['lesson mkv', 'lesson', 'lecture.mkv', MKV, 'video/x-matroska'],
    ['lesson rejects png', 'lesson', 'image.png', PNG, null],
    ['lesson rejects fake pdf', 'lesson', 'notes.pdf', ZIP, null],
    ['lesson rejects text pdf', 'lesson', 'notes.pdf', TEXT, null],
    ['lesson rejects fake mp4', 'lesson', 'lecture.mp4', TEXT, null],
    ['lesson rejects pdf bytes named mp4', 'lesson', 'lecture.mp4', PDF, null],
    ['lesson rejects avi bytes named mkv', 'lesson', 'lecture.mkv', Buffer.from('RIFFxxxxAVI ', 'ascii'), null],
    ['submission rejects mp4', 'submission', 'answer.mp4', MP4, null],
    ['submission pdf', 'submission', 'answer.pdf', PDF, 'application/pdf'],
    ['submission docx', 'submission', 'answer.docx', ZIP, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['submission png', 'submission', 'answer.png', PNG, 'image/png'],
    ['submission jpg (jpeg extension)', 'submission', 'answer.jpeg', JPG, 'image/jpeg'],
    ['submission rejects webp', 'submission', 'answer.webp', WEBP, null],
    ['submission rejects pptx', 'submission', 'deck.pptx', ZIP, null],
    ['avatar png', 'avatar', 'me.png', PNG, 'image/png'],
    ['avatar jpg', 'avatar', 'me.jpg', JPG, 'image/jpeg'],
    ['avatar webp', 'avatar', 'me.webp', WEBP, 'image/webp'],
    ['avatar rejects non-webp RIFF', 'avatar', 'me.webp', NOT_WEBP, null],
    ['avatar rejects pdf', 'avatar', 'me.pdf', PDF, null],
    ['avatar rejects docx as png', 'avatar', 'me.png', ZIP, null],
    ['unknown extension', 'lesson', 'payload.exe', ZIP, null],
    ['no extension', 'lesson', 'readme', PDF, null],
    ['dot-only name', 'lesson', '.pdf', PDF, null],
  ];

  it.each(cases)('%s', (_label, context, filename, head, expectedMime) => {
    if (expectedMime === null) {
      expect(() => detectAllowedFileType(context, filename, head)).toThrow(UnsupportedUploadTypeError);
    } else {
      const detected = detectAllowedFileType(context, filename, head);
      expect(detected.mimeType).toBe(expectedMime);
    }
  });

  it('rejects truncated signatures', () => {
    expect(() => detectAllowedFileType('lesson', 'short.pdf', Buffer.from('%PDF'))).toThrow();
    expect(() => detectAllowedFileType('avatar', 'short.png', PNG.subarray(0, 7))).toThrow();
    expect(() => detectAllowedFileType('submission', 'short.jpg', JPG.subarray(0, 2))).toThrow();
  });

  it('accepts a matching PDF signature even when prefixed data is short', () => {
    expect(detectAllowedFileType('lesson', 'minimal.pdf', Buffer.from('%PDF-', 'ascii')).extension).toBe('pdf');
  });
});

describe('upload size limits per context', () => {
  it('allows valid sizes and rejects zero, negative and oversized files', () => {
    expect(validateUploadSize('avatar', 1).ok).toBe(true);
    expect(validateUploadSize('avatar', UPLOAD_CONTEXT_POLICIES.avatar.maxBytes).ok).toBe(true);
    expect(validateUploadSize('avatar', UPLOAD_CONTEXT_POLICIES.avatar.maxBytes + 1).ok).toBe(false);
    expect(validateUploadSize('avatar', 0).ok).toBe(false);
    expect(validateUploadSize('avatar', -5).ok).toBe(false);
    expect(validateUploadSize('avatar', 1.5).ok).toBe(false);
    expect(validateUploadSize('lesson', 4 * 1024 * 1024 * 1024).ok).toBe(true);
    expect(validateUploadSize('lesson', 4 * 1024 * 1024 * 1024 + 1).ok).toBe(false);
    expect(maxUploadBytesFor('submission')).toBe(1024 * 1024 * 1024);
  });
});

describe('fileExtension', () => {
  it('normalises extension case and strips paths', () => {
    expect(fileExtension('C:\\Users\\me\\NOTES.PDF')).toBe('pdf');
    expect(fileExtension('../dir/Slide.PPTX')).toBe('pptx');
    expect(fileExtension('archive.tar.gz')).toBe('gz');
    expect(fileExtension('noext')).toBe('');
    expect(fileExtension('.hidden')).toBe('');
    expect(fileExtension('trailing.')).toBe('');
  });
});
