export const MEDIA_QUEUE = 'media';
export const MEDIA_SCAN_JOB_NAME = 'scan-upload';

export const QUARANTINE_PREFIX = 'quarantine';
export const BLOBS_PREFIX = 'blobs';

export interface MediaScanJobData {
  institutionId: string;
  uploadId: string;
}

export function quarantineKey(institutionId: string, uploadSessionId: string): string {
  return `${QUARANTINE_PREFIX}/${institutionId}/${uploadSessionId}`;
}

export function blobStorageKey(sha256: string): string {
  return `${BLOBS_PREFIX}/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}
