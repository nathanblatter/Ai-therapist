// How a session ended: the classification every part of P3 shares.
import { describe, it, expect } from 'vitest';
import {
  CLIENT_END_CAUSES,
  END_REASONS,
  endedOnGenericMessage,
  endingCategory,
  honestScreenFor,
  isClientEndCause,
  readSessionEndingView,
  reasonFromClientCause,
  reasonFromServerEnd,
  type EndReason,
} from './sessionEnding';

describe('endingCategory', () => {
  it.each<[EndReason, string]>([
    ['participant_ended', 'finished'],
    ['page_closed', 'finished'],
    ['duration_limit', 'finished'],
    ['model_ended', 'finished'],
    ['admin_ended', 'finished'],
    ['eligibility_end', 'finished'],
    ['account_changed', 'finished'],
    ['continued_in_voice', 'finished'],
    ['crisis_wind_down', 'handed_to_person'],
    ['vendor_cut_content', 'paused_our_side'],
    ['vendor_cut_expired', 'paused_our_side'],
    ['vendor_closed', 'paused_our_side'],
    ['connection_lost', 'paused_our_side'],
    ['monitoring_lost', 'paused_our_side'],
    ['voice_service_failed', 'paused_our_side'],
    ['start_failed', 'paused_our_side'],
    ['server_error', 'paused_our_side'],
    ['abandoned', 'unknown'],
    ['unspecified', 'unknown'],
    ['not_recorded', 'unknown'],
  ])('%s is %s when the session was not at high risk', (reason, category) => {
    expect(endingCategory(reason, false)).toBe(category);
  });

  it('covers every reason', () => {
    for (const reason of END_REASONS) expect(endingCategory(reason, false)).toBeTypeOf('string');
  });

  it('a session at high risk ended on the safety path, whatever the mechanical cause', () => {
    for (const reason of [
      'participant_ended',
      'duration_limit',
      'connection_lost',
      'vendor_cut_content',
      'monitoring_lost',
      'abandoned',
      'unspecified',
    ] as const) {
      expect(endingCategory(reason, true)).toBe('handed_to_person');
    }
  });

  it('but a continuation, a session that never started and an unrecorded ending are not relabelled', () => {
    expect(endingCategory('continued_in_voice', true)).toBe('finished');
    expect(endingCategory('start_failed', true)).toBe('paused_our_side');
    expect(endingCategory('not_recorded', true)).toBe('unknown');
  });

  it('nothing unknown is ever rounded to finished', () => {
    for (const reason of ['abandoned', 'unspecified', 'not_recorded'] as const) {
      expect(endingCategory(reason, false)).not.toBe('finished');
    }
  });
});

describe('what the browser may name', () => {
  it('only its own causes; anything else is stored as unspecified', () => {
    expect(reasonFromClientCause('connection_lost')).toBe('connection_lost');
    expect(reasonFromClientCause('participant_ended')).toBe('participant_ended');
    // The browser cannot claim what only the server can know.
    for (const forged of ['admin_ended', 'crisis_wind_down', 'monitoring_lost', 'abandoned', 'DROP TABLE', 7, null]) {
      expect(isClientEndCause(forged)).toBe(false);
      expect(reasonFromClientCause(forged)).toBe('unspecified');
    }
  });

  it('"the server ended it" names no reason of its own', () => {
    expect(isClientEndCause('server_ended')).toBe(true);
    expect(reasonFromClientCause('server_ended')).toBe('unspecified');
    expect(reasonFromClientCause(undefined)).toBe('unspecified');
  });

  it('every other client cause is a reason', () => {
    for (const cause of CLIENT_END_CAUSES) {
      if (cause === 'server_ended') continue;
      expect(END_REASONS).toContain(cause);
    }
  });
});

describe('reasonFromServerEnd', () => {
  it.each([
    ['duration_limit', 'duration_limit'],
    ['model_end_session', 'model_ended'],
    ['eligibility_minor_end', 'eligibility_end'],
    ['account_changed', 'account_changed'],
    ['crisis_wind_down', 'crisis_wind_down'],
    ['sideband_lost', 'monitoring_lost'],
    ['abandoned', 'abandoned'],
    ['admin_ended', 'admin_ended'],
    ['upstream_unavailable', 'voice_service_failed'],
    ['upstream_lost', 'voice_service_failed'],
    ['client_disconnected', 'connection_lost'],
    ['client_never_connected', 'start_failed'],
  ])('%s -> %s', (raw, reason) => {
    expect(reasonFromServerEnd(raw)).toBe(reason);
  });

  it('a reason it does not know is a server failure, not a finished session', () => {
    expect(reasonFromServerEnd('some_future_reason')).toBe('server_error');
    expect(reasonFromServerEnd(undefined)).toBe('server_error');
    expect(endingCategory(reasonFromServerEnd('resume_failed'), false)).toBe('paused_our_side');
  });
});

describe('readSessionEndingView', () => {
  const good = {
    sessionId: 's1',
    category: 'handed_to_person',
    reason: 'participant_ended',
    source: 'client',
    safetyPath: true,
    facts: { teamAlerted: 'yes', saved: 'yes' },
    continuedIn: null,
  };

  it('reads a well-formed answer', () => {
    expect(readSessionEndingView(good)).toEqual(good);
  });

  it.each([
    ['nothing', null],
    ['an error body', { error: 'Session not found' }],
    ['an unknown category', { ...good, category: 'great' }],
    ['an unknown reason', { ...good, reason: 'because' }],
    ['no session id', { ...good, sessionId: undefined }],
  ])('%s is null (the browser falls back to what it saw)', (_label, body) => {
    expect(readSessionEndingView(body)).toBeNull();
  });

  it('a fact it cannot read is unknown, never yes and never no', () => {
    const view = readSessionEndingView({ ...good, facts: { teamAlerted: true, saved: 1 }, safetyPath: 'yes' });
    expect(view?.facts).toEqual({ teamAlerted: 'unknown', saved: 'unknown' });
    expect(view?.safetyPath).toBeNull();
    expect(readSessionEndingView({ ...good, facts: undefined })?.facts).toEqual({
      teamAlerted: 'unknown',
      saved: 'unknown',
    });
  });
});

describe('endedOnGenericMessage (the PRD measure)', () => {
  const base = { category: 'paused_our_side', reason: 'connection_lost', screen: 'legacy', continued: false } as const;

  it('a lost connection shown the legacy path is the generic message', () => {
    expect(endedOnGenericMessage(base)).toBe('yes');
    expect(endedOnGenericMessage({ ...base, reason: 'vendor_closed' })).toBe('yes');
    expect(endedOnGenericMessage({ ...base, reason: 'monitoring_lost' })).toBe('yes');
    expect(endedOnGenericMessage({ ...base, category: 'finished', reason: 'admin_ended' })).toBe('yes');
  });

  it('an ending on the safety path shown "Session complete" is generic too', () => {
    expect(endedOnGenericMessage({ ...base, category: 'handed_to_person', reason: 'participant_ended' })).toBe('yes');
  });

  it('the legacy path is not generic for the endings it has words for', () => {
    for (const reason of ['participant_ended', 'duration_limit', 'model_ended', 'eligibility_end'] as const) {
      expect(endedOnGenericMessage({ ...base, category: 'finished', reason })).toBe('no');
    }
  });

  it('an honest end screen, a continuation, the recovery screen and the signed-out screen are not generic', () => {
    for (const screen of [
      'honest_finished',
      'honest_safety',
      'honest_paused',
      'continuation',
      'recovery',
      'signed_out',
      'start_failed',
    ] as const) {
      expect(endedOnGenericMessage({ ...base, screen })).toBe('no');
    }
    expect(endedOnGenericMessage({ ...base, reason: 'vendor_cut_content', continued: true })).toBe('no');
    expect(endedOnGenericMessage({ ...base, category: 'finished', reason: 'continued_in_voice', screen: null })).toBe(
      'no',
    );
  });

  it('a screen the browser never reported is unknown, not "no"', () => {
    expect(endedOnGenericMessage({ ...base, screen: null })).toBe('unknown');
    expect(endedOnGenericMessage({ ...base, category: 'finished', reason: 'participant_ended', screen: null })).toBe(
      'unknown',
    );
  });

  it('unless nobody was there to read one', () => {
    expect(endedOnGenericMessage({ category: 'finished', reason: 'page_closed', screen: null, continued: false })).toBe(
      'no',
    );
    expect(endedOnGenericMessage({ category: 'unknown', reason: 'abandoned', screen: null, continued: false })).toBe(
      'no',
    );
  });

  it('a swept session the server renamed counts as the swept session it is; the reason alone does not', () => {
    for (const reason of ['server_restarted', 'vendor_cut_content', 'vendor_cut_expired'] as const) {
      expect(endedOnGenericMessage({ ...base, reason, screen: null, swept: true })).toBe('no');
      // The same reason with a participant who was there and reported nothing.
      expect(endedOnGenericMessage({ ...base, reason, screen: null })).toBe('unknown');
      expect(endedOnGenericMessage({ ...base, reason, screen: null, swept: false })).toBe('unknown');
      // A screen that WAS reported still decides, as for `abandoned`.
      expect(endedOnGenericMessage({ ...base, reason, swept: true })).toBe('yes');
    }
    // The sweep reaching a session that already ended for its own reason changes nothing.
    expect(endedOnGenericMessage({ ...base, reason: 'duration_limit', screen: null, swept: true })).toBe('unknown');
  });
});

describe('honestScreenFor', () => {
  it('one screen per ending; an unclassified ending uses the finished frame', () => {
    expect(honestScreenFor('finished')).toBe('honest_finished');
    expect(honestScreenFor('handed_to_person')).toBe('honest_safety');
    expect(honestScreenFor('paused_our_side')).toBe('honest_paused');
    expect(honestScreenFor('unknown')).toBe('honest_finished');
  });
});
