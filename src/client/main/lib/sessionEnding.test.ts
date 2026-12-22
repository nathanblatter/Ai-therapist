// How the browser names, sends, resolves and reports a session's ending
// (harness PRD P3).
import { describe, it, expect, vi } from 'vitest';
import {
  causeFromLiveClose,
  causeFromServerStatus,
  createEndCauseTracker,
  endRequestBody,
  fetchSessionEnding,
  placeholderEnding,
  reportEndScreen,
  resolveEnding,
  screenShown,
} from './sessionEnding';
import type { SessionEndingView } from '../../../shared/sessionEnding';

const view = (over: Partial<SessionEndingView> = {}): SessionEndingView => ({
  sessionId: 's1',
  category: 'finished',
  reason: 'participant_ended',
  source: 'client',
  safetyPath: false,
  facts: { teamAlerted: 'no', saved: 'yes' },
  continuedIn: null,
  ...over,
});

const jsonResponse = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;

describe('the cause tracker', () => {
  it('the first cause named stands: a lost connection is not relabelled by an End press that joins it', () => {
    const t = createEndCauseTracker();
    t.note('connection_lost');
    t.note('participant_ended');
    expect(t.peek()).toBe('connection_lost');
    expect(t.take()).toBe('connection_lost');
    expect(t.take()).toBeNull();
  });

  it('reset forgets it for the next session', () => {
    const t = createEndCauseTracker();
    t.note('duration_limit');
    t.reset();
    expect(t.peek()).toBeNull();
    t.note('participant_ended');
    expect(t.take()).toBe('participant_ended');
  });
});

describe('naming causes', () => {
  it('a vendor close the browser did not ask for', () => {
    expect(causeFromLiveClose('content')).toBe('vendor_cut_content');
    expect(causeFromLiveClose('expired')).toBe('vendor_cut_expired');
    expect(causeFromLiveClose('ended')).toBe('vendor_closed');
    expect(causeFromLiveClose(undefined)).toBe('vendor_closed');
  });

  it('a server "ended" notice', () => {
    expect(causeFromServerStatus({ reason: 'duration_limit' })).toBe('duration_limit');
    expect(causeFromServerStatus({ reason: 'account_changed' })).toBe('account_changed');
    expect(causeFromServerStatus({ reason: 'model_end_session' })).toBe('model_ended');
    expect(causeFromServerStatus({ reason: 'eligibility_minor_end' })).toBe('eligibility_end');
    // Anything else: the server knows why, the browser does not pretend to.
    expect(causeFromServerStatus({ reason: 'sideband_lost' })).toBe('server_ended');
    expect(causeFromServerStatus({})).toBe('server_ended');
    expect(causeFromServerStatus(null)).toBe('server_ended');
  });
});

describe('endRequestBody', () => {
  it('adds the cause beside what the route already takes', () => {
    expect(JSON.parse(endRequestBody('participant_ended', { sessionId: 'c1' }))).toEqual({
      sessionId: 'c1',
      cause: 'participant_ended',
    });
    expect(JSON.parse(endRequestBody('connection_lost'))).toEqual({ cause: 'connection_lost' });
  });

  it('with no cause the body is what it was before', () => {
    expect(endRequestBody(null, { sessionId: 'c1' })).toBe(JSON.stringify({ sessionId: 'c1' }));
    expect(endRequestBody(null)).toBe('{}');
  });
});

describe('resolveEnding', () => {
  it('the server\u2019s classification wins over what the browser thought', () => {
    const ending = resolveEnding(
      view({ category: 'handed_to_person', reason: 'vendor_cut_content', facts: { teamAlerted: 'yes', saved: 'yes' } }),
      'participant_ended',
      false,
    );
    expect(ending).toEqual({
      category: 'handed_to_person',
      reason: 'vendor_cut_content',
      facts: { teamAlerted: 'yes', saved: 'yes' },
      decidedBy: 'server',
    });
  });

  it('no server record: the browser\u2019s cause with the server\u2019s facts and its safety flag', () => {
    const ending = resolveEnding(
      view({
        category: 'unknown',
        reason: 'not_recorded',
        safetyPath: true,
        facts: { teamAlerted: 'no', saved: 'yes' },
      }),
      'connection_lost',
      false,
    );
    expect(ending).toEqual({
      category: 'handed_to_person',
      reason: 'connection_lost',
      facts: { teamAlerted: 'no', saved: 'yes' },
      decidedBy: 'browser',
    });
  });

  it('server unreachable: the browser\u2019s cause, and every fact unknown', () => {
    expect(resolveEnding(null, 'connection_lost', false)).toEqual({
      category: 'paused_our_side',
      reason: 'connection_lost',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'browser',
    });
  });

  it('server unreachable in a session the browser saw flagged high: the safety screen, with no claim of an alert', () => {
    const ending = resolveEnding(null, 'connection_lost', true);
    expect(ending.category).toBe('handed_to_person');
    expect(ending.facts.teamAlerted).toBe('unknown');
  });

  it('the server\u2019s "not on the safety path" is believed over the browser\u2019s crisis flag', () => {
    const ending = resolveEnding(
      view({ reason: 'unspecified', category: 'unknown', safetyPath: false }),
      'participant_ended',
      true,
    );
    expect(ending.category).toBe('finished');
  });

  it('nobody knows: unknown, which is never shown as finished-with-thanks or as an alert', () => {
    expect(resolveEnding(null, null, false)).toEqual({
      category: 'unknown',
      reason: 'unspecified',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'browser',
    });
    expect(resolveEnding(null, 'server_ended', false).category).toBe('unknown');
  });
});

describe('fetchSessionEnding', () => {
  it('reads the server\u2019s answer', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(view()));
    expect(await fetchSessionEnding('s 1', fetchImpl)).toEqual(view());
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/sessions/s%201/ending',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it.each([
    ['an error status', async () => jsonResponse({ error: 'no' }, false)],
    ['a body that is not an ending', async () => jsonResponse({ hello: 'world' })],
    ['a network failure', async () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'a body that is not JSON',
      async () => ({ ok: true, json: async () => Promise.reject(new SyntaxError('x')) }) as unknown as Response,
    ],
  ])('%s is null', async (_label, impl) => {
    expect(await fetchSessionEnding('s1', vi.fn(impl))).toBeNull();
  });

  it('does not keep the end screen waiting: a server that never answers is given up on', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      );
      const pending = fetchSessionEnding('s1', fetchImpl, 2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(await pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('screenShown', () => {
  const ending = resolveEnding(null, 'connection_lost', false);

  it('switch off: always the legacy screen, whatever the ending', () => {
    expect(screenShown({ honestEndings: false, ending: null, signedOut: false })).toBe('legacy');
    expect(screenShown({ honestEndings: false, ending, signedOut: false })).toBe('legacy');
  });

  it('switch on: the screen for the category', () => {
    expect(screenShown({ honestEndings: true, ending, signedOut: false })).toBe('honest_paused');
    expect(
      screenShown({ honestEndings: true, ending: resolveEnding(null, 'participant_ended', false), signedOut: false }),
    ).toBe('honest_finished');
    expect(
      screenShown({ honestEndings: true, ending: resolveEnding(null, 'participant_ended', true), signedOut: false }),
    ).toBe('honest_safety');
  });

  it('the signed-out screen covers either', () => {
    expect(screenShown({ honestEndings: true, ending, signedOut: true })).toBe('signed_out');
    expect(screenShown({ honestEndings: false, ending: null, signedOut: true })).toBe('signed_out');
  });
});

describe('reportEndScreen', () => {
  it('posts the screen for the session', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    await reportEndScreen('s1', 'legacy', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/sessions/s1/ending/screen',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ screen: 'legacy' }), keepalive: true }),
    );
  });

  it('never throws and does nothing without a session', async () => {
    const failing = vi.fn(async () => Promise.reject(new TypeError('offline')));
    await expect(reportEndScreen('s1', 'honest_paused', failing)).resolves.toBeUndefined();
    const unused = vi.fn();
    await reportEndScreen(null, 'legacy', unused);
    expect(unused).not.toHaveBeenCalled();
  });
});

// Harness wave 4, package X4 (audit recount 3, path 8). The server's answer
// can carry a recorded reason and NO safety path: it could not read the
// session's risk, and its category is then only the mechanical cause's. A
// browser that saw the server's high-risk signal used to take that category
// on its word and show a calm screen with no crisis lines.
describe('the server could not say whether the session was at high risk (safetyPath null)', () => {
  const unreadable = (over: Partial<SessionEndingView> = {}) =>
    view({ safetyPath: null, facts: { teamAlerted: 'unknown', saved: 'unknown' }, ...over });

  it('a browser that saw the crisis puts the ending on the safety path, keeping the server\u2019s reason and facts', () => {
    expect(resolveEnding(unreadable(), 'participant_ended', true)).toEqual({
      category: 'handed_to_person',
      reason: 'participant_ended',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'browser',
    });
    expect(
      resolveEnding(unreadable({ category: 'paused_our_side', reason: 'vendor_cut_content' }), null, true).category,
    ).toBe('handed_to_person');
    expect(resolveEnding(unreadable({ category: 'unknown', reason: 'abandoned' }), null, true).category).toBe(
      'handed_to_person',
    );
  });

  it('a browser that saw no crisis shows what the server said, as before', () => {
    expect(resolveEnding(unreadable(), 'participant_ended', false)).toEqual({
      category: 'finished',
      reason: 'participant_ended',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'server',
    });
  });

  it('the server DID say: its answer stands either way, whatever the browser saw', () => {
    expect(resolveEnding(view({ safetyPath: false }), 'participant_ended', true)).toMatchObject({
      category: 'finished',
      decidedBy: 'server',
    });
    expect(
      resolveEnding(view({ safetyPath: true, category: 'handed_to_person' }), 'participant_ended', false),
    ).toMatchObject({ category: 'handed_to_person', decidedBy: 'server' });
  });

  it('never OFF the safety path, and never onto it for a continuation or a session that never started', () => {
    expect(
      resolveEnding(unreadable({ category: 'handed_to_person', reason: 'crisis_wind_down' }), null, false).category,
    ).toBe('handed_to_person');
    expect(resolveEnding(unreadable({ reason: 'continued_in_voice' }), null, true)).toMatchObject({
      category: 'finished',
      decidedBy: 'server',
    });
    expect(
      resolveEnding(unreadable({ category: 'paused_our_side', reason: 'start_failed' }), null, true).category,
    ).toBe('paused_our_side');
  });

  it('a server restart has the paused screen, and the safety one in a crisis', () => {
    expect(
      resolveEnding(view({ category: 'paused_our_side', reason: 'server_restarted' }), 'connection_lost', false),
    ).toMatchObject({ category: 'paused_our_side', reason: 'server_restarted', decidedBy: 'server' });
    expect(
      resolveEnding(unreadable({ category: 'paused_our_side', reason: 'server_restarted' }), null, true).category,
    ).toBe('handed_to_person');
  });
});

describe('the placeholder header (while the ending is fetched, and when it never arrives)', () => {
  it('with no crisis seen it is what it always was: nothing known, the plain "ended"', () => {
    expect(placeholderEnding(false)).toEqual(resolveEnding(null, null, false));
    expect(placeholderEnding(false)).toEqual({
      category: 'unknown',
      reason: 'unspecified',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'browser',
    });
  });

  it('with the crisis seen in this session it is the safety screen, claiming nothing about alerts or saving', () => {
    expect(placeholderEnding(true)).toEqual({
      category: 'handed_to_person',
      reason: 'unspecified',
      facts: { teamAlerted: 'unknown', saved: 'unknown' },
      decidedBy: 'browser',
    });
    expect(screenShown({ honestEndings: true, ending: placeholderEnding(true), signedOut: false })).toBe(
      'honest_safety',
    );
  });
});

describe('honest_endings OFF: nothing the participant sees depends on any of this', () => {
  it('the screen is the legacy one for every ending these changes can produce', () => {
    const endings = [
      resolveEnding(view({ safetyPath: null }), 'participant_ended', true),
      resolveEnding(view({ safetyPath: null }), 'participant_ended', false),
      resolveEnding(view({ category: 'paused_our_side', reason: 'server_restarted' }), null, false),
      placeholderEnding(true),
      placeholderEnding(false),
      null,
    ];
    for (const ending of endings) {
      expect(screenShown({ honestEndings: false, ending, signedOut: false })).toBe('legacy');
    }
  });
});

describe('endRequestBody: telling the server the browser saw the crisis', () => {
  it('without a crisis the body is byte for byte what it was', () => {
    expect(endRequestBody('participant_ended', { sessionId: 's1' }, false)).toBe(
      endRequestBody('participant_ended', { sessionId: 's1' }),
    );
    expect(endRequestBody('participant_ended', {}, false)).toBe('{"cause":"participant_ended"}');
    expect(endRequestBody(null, {}, false)).toBe('{}');
  });

  it('with one, `crisisActive: true` is added and nothing else changes', () => {
    expect(JSON.parse(endRequestBody('connection_lost', { sessionId: 's1' }, true))).toEqual({
      sessionId: 's1',
      cause: 'connection_lost',
      crisisActive: true,
    });
    expect(JSON.parse(endRequestBody(null, {}, true))).toEqual({ crisisActive: true });
  });
});
