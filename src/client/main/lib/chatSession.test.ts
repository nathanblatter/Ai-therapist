import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mayReturnToVoice,
  recordHandoffFallback,
  requestChatSession,
  requestHandoffChat,
  sendChatMessage,
} from './chatSession';
import { HANDOFF_START_TIMEOUT_MS } from './crisisRecovery';

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
/** The one request made: its path and JSON body. */
const sent = () => {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0];
  expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
  return [url, JSON.parse(init.body)];
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('requestChatSession', () => {
  const ask = () => requestChatSession({ language: 'en', checkin: null });

  it('returns the created session with the opening the server wrote', async () => {
    reply(200, { sessionId: 'c1', opening: 'Hello.' });
    expect(await ask()).toEqual({ kind: 'created', sessionId: 'c1', opening: 'Hello.' });
    expect(sent()).toEqual(['/api/chat/start', { language: 'en', checkin: null }]);
  });

  it.each([[''], [undefined], [7]])('an opening of %j is none', async (opening) => {
    reply(200, { sessionId: 'c1', opening });
    expect(await ask()).toMatchObject({ kind: 'created', opening: null });
  });

  it.each([
    [429, { limit: 1 }, { kind: 'session_limit', body: { limit: 1 } }],
    [429, 'not json', { kind: 'session_limit', body: null }],
    [
      403,
      { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } },
      { kind: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } },
    ],
    [403, { error: 'study_status', studyStatus: 'paused' }, { kind: 'study_status', status: 'paused' }],
    [403, { error: 'study_status', studyStatus: 'withdrawn' }, { kind: 'study_status', status: 'withdrawn' }],
    [403, { error: 'identifier_blocked' }, { kind: 'study_status', status: 'access_blocked' }],
    [503, { message: 'busy' }, { kind: 'unavailable', message: 'busy' }],
    [200, { alreadyActive: true, sessionId: 'other' }, { kind: 'already_active' }],
  ])('%i %j is a refusal, not a failure', async (status, body, answer) => {
    reply(status, body);
    expect(await ask()).toEqual(answer);
  });

  it.each([
    [403, { message: 'no' }, 'no'],
    [403, 'not json', 'Chat session start was forbidden (403)'],
    [503, {}, 'Chat session start failed (503)'],
    [500, { message: 'internals' }, 'Chat session start failed (500)'],
  ])('%i %j throws', async (status, body, message) => {
    reply(status, body);
    await expect(ask()).rejects.toThrow(message);
  });
});

describe('requestHandoffChat', () => {
  const cut = { voiceSessionId: 'v1', reason: 'content' } as const;

  it('asks for a continuation of the cut call', async () => {
    reply(200, { sessionId: 'c1', opening: 'I am still here.', handoff: { kind: 'crisis' } });
    expect(await requestHandoffChat('en', cut)).toMatchObject({ screen: 'chat', firstMessage: 'I am still here.' });
    expect(sent()).toEqual(['/api/chat/start', { language: 'en', continued_from: 'v1', handoff_reason: 'content' }]);
  });

  it('a refusal, a network failure and a body that is not JSON are outcomes, never rejections', async () => {
    reply(500, {});
    expect(await requestHandoffChat('en', cut)).toEqual({ screen: 'failed', reason: 'status 500' });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await requestHandoffChat('en', cut)).toEqual({ screen: 'failed', reason: 'no response: offline' });
    reply(200, 'not json');
    expect(await requestHandoffChat('en', cut)).toEqual({ screen: 'failed', reason: 'no session id' });
  });

  it('gives up on a server that does not answer', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_url, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    let outcome: unknown = null;
    void requestHandoffChat('en', cut).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(HANDOFF_START_TIMEOUT_MS - 1);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ screen: 'failed', reason: 'no response: aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('recordHandoffFallback', () => {
  it.each([
    [200, { recorded: true }, true],
    [200, { recorded: false }, false],
    [200, 'not json', false],
    [503, { recorded: true }, false],
  ])('%i %j -> %s', async (status, body, recorded) => {
    reply(status, body);
    expect(await recordHandoffFallback('c1', { continued_from: 'v1', reason: 'content' })).toBe(recorded);
    expect(sent()).toEqual([
      '/api/chat/handoff-fallback',
      { sessionId: 'c1', continued_from: 'v1', reason: 'content' },
    ]);
  });
});

describe('mayReturnToVoice', () => {
  it.each([
    [200, { allowed: true }, true],
    [200, { allowed: 'yes' }, false],
    [200, {}, false],
    [403, { allowed: true }, false],
  ])('%i %j -> %s', async (status, body, allowed) => {
    reply(status, body);
    expect(await mayReturnToVoice('c1')).toBe(allowed);
    expect(sent()).toEqual(['/api/chat/voice-return', { sessionId: 'c1' }]);
  });
});

describe('sendChatMessage', () => {
  it('sends the message, and a hand-off the server has not recorded only when there is one', async () => {
    reply(200, { response: 'hi' });
    await sendChatMessage('c1', 'hello', null);
    expect(sent()).toEqual(['/api/chat/message', { sessionId: 'c1', message: 'hello' }]);
    fetchMock.mockReset();
    reply(200, { response: 'hi' });
    await sendChatMessage('c1', 'hello', { continued_from: 'v1', reason: 'expired' });
    expect(sent()[1]).toEqual({
      sessionId: 'c1',
      message: 'hello',
      handoff_fallback: { continued_from: 'v1', reason: 'expired' },
    });
  });

  it('reads a plain reply', async () => {
    reply(200, { response: 'hi' });
    expect(await sendChatMessage('c1', 'm', null)).toEqual({
      kind: 'reply',
      text: 'hi',
      toolEvents: [],
      sessionEnded: false,
      voiceReturnAllowed: null,
      fallbackRecorded: false,
    });
  });

  it('reads everything a reply can carry, and never passes on a tool that ends the session', async () => {
    reply(200, {
      response: 'bye',
      sessionEnded: true,
      handoff: { voiceReturnAllowed: false, recorded: true },
      toolEvents: [
        { name: 'end_session' },
        { name: 'stopSession' },
        { name: 'show_resource_card' },
        { name: 'show_safety_plan', args: { a: 1 }, unconfirmed: true },
      ],
    });
    expect(await sendChatMessage('c1', 'm', null)).toEqual({
      kind: 'reply',
      text: 'bye',
      toolEvents: [
        { name: 'show_resource_card', args: {}, unconfirmed: false },
        { name: 'show_safety_plan', args: { a: 1 }, unconfirmed: true },
      ],
      sessionEnded: true,
      voiceReturnAllowed: false,
      fallbackRecorded: true,
    });
  });

  it.each([
    [403, { error: 'identifier_blocked' }, { kind: 'access_blocked' }],
    [409, { error: 'session_unavailable', message: 'gone' }, { kind: 'notice', text: 'gone' }],
    [
      409,
      { error: 'session_unavailable' },
      { kind: 'notice', text: 'This conversation is no longer available. Please start a new session.' },
    ],
    [503, { error: 'database_unavailable', message: 'call 988' }, { kind: 'notice', text: 'call 988' }],
  ])('%i %j is the server explaining itself', async (status, body, answer) => {
    reply(status, body);
    expect(await sendChatMessage('c1', 'm', null)).toEqual(answer);
  });

  it.each([
    [403, { error: 'other' }],
    [409, { error: 'other', message: 'x' }],
    [503, { error: 'database_unavailable' }],
    [503, { error: 'session_unavailable', message: 'x' }],
    [500, 'not json'],
  ])('%i %j throws', async (status, body) => {
    reply(status, body);
    await expect(sendChatMessage('c1', 'm', null)).rejects.toThrow('Failed to send message');
  });
});
