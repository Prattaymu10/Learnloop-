import type { LessonStatus } from '@learnloop/db';

/**
 * Lesson processing state machine (FR-3.12):
 *   uploading -> quarantined -> processing -> playable -> ready | failed | infected
 *
 * `playable` means the progressive rung (360p) is ready while other artefacts
 * still encode; `ready` means every rendition, poster, sprite and caption track
 * has finished. `failed` can be retried back into `processing`; `infected` and
 * discarded lessons are terminal.
 */
export const LESSON_TRANSITIONS: Record<LessonStatus, readonly LessonStatus[]> = {
  uploading: ['quarantined', 'failed', 'infected'],
  quarantined: ['processing', 'failed', 'infected'],
  processing: ['playable', 'ready', 'failed', 'infected'],
  playable: ['ready', 'failed', 'infected'],
  ready: ['failed'],
  failed: ['processing'],
  infected: [],
};

export function canTransitionLesson(from: LessonStatus, to: LessonStatus): boolean {
  if (from === to) return true;
  return LESSON_TRANSITIONS[from]?.includes(to) ?? false;
}

export class InvalidLessonTransitionError extends Error {
  readonly code = 'invalid_lesson_transition';
  constructor(
    readonly from: LessonStatus,
    readonly to: LessonStatus,
  ) {
    super(`Invalid lesson state transition: ${from} -> ${to}`);
    this.name = 'InvalidLessonTransitionError';
  }
}

export function assertLessonTransition(from: LessonStatus, to: LessonStatus): void {
  if (!canTransitionLesson(from, to)) {
    throw new InvalidLessonTransitionError(from, to);
  }
}

/** Statuses from which playback is allowed. */
export function isPlayableStatus(status: LessonStatus): boolean {
  return status === 'playable' || status === 'ready';
}
