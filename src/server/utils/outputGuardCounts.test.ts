// The output guard's failure counts, read by the health strip (harness wave 4).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  OUTPUT_GUARD_FAILURE_WINDOW_MS,
  _resetOutputGuardCountsForTests,
  noteOutputGuardFailure,
  outputGuardFailureSnapshot,
} from './outputGuardCounts.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');

beforeEach(() => _resetOutputGuardCountsForTests());

describe('outputGuardFailureSnapshot', () => {
  it('nothing has failed: ok, zero, and no detail', () => {
    expect(outputGuardFailureSnapshot(T0)).toMatchObject({
      status: 'ok',
      detail: null,
      unscreenedCrisisReplies: 0,
      voiceScreensFailed: 0,
      failures: [],
    });
  });

  it('counts each kind, and is degraded while a failure is recent', () => {
    noteOutputGuardFailure('unscreened_crisis_reply', T0);
    noteOutputGuardFailure('unscreened_crisis_reply', T0 + 60_000);
    noteOutputGuardFailure('voice_screen_failed', T0 + 30_000);
    expect(outputGuardFailureSnapshot(T0 + 90_000)).toEqual({
      status: 'degraded',
      since: '2026-12-22T10:00:00.000Z',
      detail:
        'unscreened_crisis_reply: 2 since 2026-12-22T10:00:00.000Z; voice_screen_failed: 1 since 2026-12-22T10:00:30.000Z',
      unscreenedCrisisReplies: 2,
      voiceScreensFailed: 1,
      failures: [
        {
          kind: 'unscreened_crisis_reply',
          count: 2,
          firstAt: '2026-12-22T10:00:00.000Z',
          lastAt: '2026-12-22T10:01:00.000Z',
        },
        {
          kind: 'voice_screen_failed',
          count: 1,
          firstAt: '2026-12-22T10:00:30.000Z',
          lastAt: '2026-12-22T10:00:30.000Z',
        },
      ],
    });
  });

  it('past the window it reads ok again, and the counts since the process started are kept', () => {
    noteOutputGuardFailure('voice_screen_failed', T0);
    const later = outputGuardFailureSnapshot(T0 + OUTPUT_GUARD_FAILURE_WINDOW_MS + 1);
    expect(later.status).toBe('ok');
    expect(later.voiceScreensFailed).toBe(1);
    expect(later.detail).toContain('voice_screen_failed: 1');
  });

  it('an hour with none ends the run: `since` and its count start again, the total since the process started does not', () => {
    noteOutputGuardFailure('voice_screen_failed', T0);
    noteOutputGuardFailure('voice_screen_failed', T0 + OUTPUT_GUARD_FAILURE_WINDOW_MS); // still the same run
    expect(outputGuardFailureSnapshot(T0 + OUTPUT_GUARD_FAILURE_WINDOW_MS).since).toBe('2026-12-22T10:00:00.000Z');
    const next = T0 + 5 * OUTPUT_GUARD_FAILURE_WINDOW_MS;
    noteOutputGuardFailure('voice_screen_failed', next);
    expect(outputGuardFailureSnapshot(next + 1_000)).toMatchObject({
      status: 'degraded',
      since: '2026-12-22T15:00:00.000Z',
      detail: 'voice_screen_failed: 1 since 2026-12-22T15:00:00.000Z',
      voiceScreensFailed: 3,
    });
  });

  it('carries counts and times only', () => {
    noteOutputGuardFailure('unscreened_crisis_reply', T0);
    expect(JSON.stringify(outputGuardFailureSnapshot(T0))).not.toMatch(/session|sess_|text/i);
  });
});
