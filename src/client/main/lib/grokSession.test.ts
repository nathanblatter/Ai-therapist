import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrokServerMessage } from '../../../shared/grokVoiceProtocol';
import type { ChatMessage } from '../components/ChatLog';
import type { GrokVoiceHandlers } from './grokVoiceClient';

const { clients } = vi.hoisted(() => ({
  clients: [] as Array<{ wsPath: string; mic: unknown; handlers: GrokVoiceHandlers; stop: () => void }>,
}));
vi.mock('./grokVoiceClient', () => ({
  GrokVoiceClient: class {
    stop = vi.fn();
    constructor(
      readonly wsPath: string,
      readonly mic: unknown,
      readonly handlers: GrokVoiceHandlers,
    ) {
      clients.push(this);
    }
  },
}));

import {
  createCaptionRows,
  createGrokCall,
  detectVoiceBackend,
  requestGrokSession,
  routeGrokClose,
  routeGrokMessage,
  type GrokHandlers,
} from './grokSession';

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

beforeEach(() => {
  clients.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('detectVoiceBackend', () => {
  it('is Grok only when the server says so, and GPT-Live on any failure', async () => {
    reply(200, { voice_backend: 'grok' });
    expect(await detectVoiceBackend()).toBe('grok');
    reply(200, { voice_backend: 'live' });
    expect(await detectVoiceBackend()).toBe('live');
    reply(500, { voice_backend: 'grok' });
    expect(await detectVoiceBackend()).toBe('live');
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await detectVoiceBackend()).toBe('live');
  });
});

describe('requestGrokSession', () => {
  const ask = () => requestGrokSession({ voice: 'cedar', language: 'en', checkin: { topic: 'exams' } });

  it('returns the created session', async () => {
    reply(200, { session_id: 's1', ws_path: '/ws/s1', voice: 'v', session_limits: { max_duration_minutes: 20 } });
    expect(await ask()).toEqual({
      kind: 'created',
      sessionId: 's1',
      wsPath: '/ws/s1',
      voice: 'v',
      language: undefined,
      sessionLimits: { max_duration_minutes: 20 },
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      voice: 'cedar',
      language: 'en',
      checkin: { topic: 'exams' },
    });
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
    [403, { error: 'study_status', studyStatus: 'other' }, { kind: 'study_status', status: 'withdrawn' }],
    [409, { message: 'off' }, { kind: 'unavailable', message: 'off' }],
    [409, 'not json', { kind: 'unavailable', message: undefined }],
    [503, { error: 'database_unavailable', message: 'call 988' }, { kind: 'unavailable', message: 'call 988' }],
    [200, { session: { exists: true }, message: 'one already' }, { kind: 'already_active', message: 'one already' }],
  ])('%i %j is a refusal, not a failure', async (status, body, answer) => {
    reply(status, body);
    expect(await ask()).toEqual(answer);
  });

  it.each([
    [500, {}],
    [403, { error: 'something_else' }],
    [200, { session_id: 's1' }],
    [200, { ws_path: '/ws' }],
  ])('%i %j throws as a session-request failure', async (status, body) => {
    reply(status, body);
    await expect(ask()).rejects.toMatchObject({ name: 'SdpFetchError' });
  });
});

describe('createCaptionRows', () => {
  const said = (role: 'user' | 'assistant', itemId: string, text: string, final = false) =>
    ({ type: 'transcript', role, itemId, text, final }) as const;

  it('appends assistant deltas, replaces on the final and for the participant, and keeps turns apart', () => {
    const change = createCaptionRows();
    let rows: ChatMessage[] = [{ id: 'x', role: 'system', text: 'before' }];
    for (const msg of [
      said('assistant', '1', 'Good '),
      said('assistant', '1', 'evning'),
      said('user', '1', 'I am'),
      said('user', '1', 'I am here'),
      said('assistant', '1', 'Good evening.', true),
      said('assistant', '2', 'Next.', true),
    ]) {
      rows = change(msg)!(rows);
    }
    expect(rows.map((m) => [m.role, m.text])).toEqual([
      ['system', 'before'],
      ['assistant', 'Good evening.'],
      ['user', 'I am here'],
      ['assistant', 'Next.'],
    ]);
    expect(change(said('user', '3', ''))).toBeNull();
  });
});

/** Handlers that record what they were told, in order. */
function recorder(tearingDown = false) {
  const seen: unknown[][] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void seen.push([name, ...args]);
  const on: GrokHandlers = {
    onTranscript: note('transcript'),
    onToolCall: note('toolCall'),
    onToolOutcome: note('toolOutcome'),
    onApiError: note('apiError'),
    onSocketError: note('socketError'),
    onLink: note('link'),
    onLinkGone: note('linkGone'),
    isTearingDown: () => tearingDown,
    onEnd: note('end'),
    onNotice: note('notice'),
  };
  return { on, seen, names: () => seen.map((s) => s[0]) };
}

describe('routeGrokMessage', () => {
  it.each([
    [{ type: 'transcript', role: 'user', itemId: '1', text: 'hi', final: true }, ['transcript']],
    [{ type: 'tool_call', callId: 'c', name: 'n', args: {} }, ['toolCall', 'notice']],
    [{ type: 'tool_outcome', callId: 'c', name: 'n', overlay: 'shown' }, ['toolOutcome', 'notice']],
    [{ type: 'error', message: 'e' }, ['apiError', 'notice']],
    [{ type: 'response_done' }, ['notice']],
  ])('%j', (msg, names) => {
    const { on, names: told } = recorder();
    routeGrokMessage(msg as GrokServerMessage, on);
    expect(told()).toEqual(names);
  });

  it('a session the server ended runs the end flow with nothing said about the connection', () => {
    const { on, seen, names } = recorder();
    routeGrokMessage({ type: 'closed', reason: 'ended' }, on);
    expect(names()).toEqual(['linkGone', 'end', 'notice']);
    expect(seen[1][1]).toEqual({ cause: 'server_ended', lost: null });
  });

  it('any other reason is a lost connection', () => {
    const { on, seen } = recorder();
    routeGrokMessage({ type: 'closed', reason: 'upstream_lost' }, on);
    expect(seen[1][1]).toMatchObject({
      cause: 'connection_lost',
      lost: { detail: { stage: 'grok_closed', reason: 'upstream_lost' } },
    });
  });

  it('does not end a session that is already ending', () => {
    const { on, names } = recorder(true);
    routeGrokMessage({ type: 'closed', reason: 'ended' }, on);
    expect(names()).toEqual(['linkGone', 'notice']);
  });
});

describe('routeGrokClose', () => {
  it('ends the session when the link was not recovered', () => {
    const { on, seen, names } = recorder();
    routeGrokClose({ code: 4410, reason: 'refused', clean: false }, on);
    expect(names()).toEqual(['linkGone', 'end']);
    expect(seen[1][1]).toMatchObject({
      cause: 'connection_lost',
      lost: { detail: { stage: 'grok_socket_dropped', code: 4410 } },
    });
  });

  it('is not news after the server said closed, or during a teardown', () => {
    const clean = recorder();
    routeGrokClose({ code: 1000, reason: '', clean: true }, clean.on);
    expect(clean.names()).toEqual(['linkGone']);
    const ending = recorder(true);
    routeGrokClose({ code: 1006, reason: '', clean: false }, ending.on);
    expect(ending.names()).toEqual(['linkGone']);
  });
});

describe('createGrokCall', () => {
  it('releases the client and the microphone, once', async () => {
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const call = createGrokCall();
    call.release(); // nothing yet

    const mic = await call.openMic();
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const { on, names } = recorder();
    const client = call.createClient('/ws/s1', mic, on);
    expect(call.client()).toBe(client);
    expect(clients[0]).toMatchObject({ wsPath: '/ws/s1', mic: stream });
    clients[0].handlers.onLink!('reconnecting');
    clients[0].handlers.onError('x');
    clients[0].handlers.onMessage({ type: 'response_done' });
    clients[0].handlers.onClose({ code: 1006, reason: '', clean: false });
    expect(names()).toEqual(['link', 'socketError', 'notice', 'linkGone', 'end']);

    call.release();
    call.release();
    expect(clients[0].stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(call.client()).toBeNull();
  });
});
