import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Covers the Grok Voice proxy (docs/grok-voice.md). Priorities, in order of risk:
//
//   1. The crisis pipeline join point: every completed user transcript is
//      persisted AND scored, including when the DB insert fails.
//   2. Usage metering: billable_audio_seconds is a CUMULATIVE snapshot —
//      assigned, never summed — and token usage is deduped per response id.
//   3. Tool execution: server-side, one result per call, response.create only
//      once no calls are outstanding, plus the UI-only notice to the browser.
//   4. Audio relay in both directions, and barge-in propagation.
//   5. The control surface (steer / update / interrupt / trigger / disconnect).
//   6. Refusal loops: xAI moderation can brick a session with a repeated canned
//      refusal — the proxy must steer, then speak for itself, and keep scoring
//      the participant's turns throughout.
//   7. Failure handling: an upstream drop fails closed; a browser that never
//      attaches or drops without ending gets the session ended.
//   8. Reconnection (ai-therapist-245): a dropped browser socket re-attaches
//      to the live upstream inside the window; a dropped upstream is
//      re-dialled with xAI's conversation id, replays nothing, keeps usage
//      assigned, queues steers, and fails closed past the window.
//
// Both sockets (xAI upstream and the browser client) are EventEmitter fakes.

const {
  queryMock,
  insertMessagesBatchMock,
  insertToolInvocationMock,
  recordLlmUsageMock,
  recordLiveUsageMock,
  runCrisisPipelineMock,
  executeToolMock,
  broadcastMock,
  serverEndSessionMock,
  phaseScheduleMock,
  logInterventionActionMock,
} = vi.hoisted(() => ({
  queryMock: vi.fn(),
  insertMessagesBatchMock: vi.fn(),
  insertToolInvocationMock: vi.fn(),
  recordLlmUsageMock: vi.fn(),
  recordLiveUsageMock: vi.fn(),
  runCrisisPipelineMock: vi.fn(),
  executeToolMock: vi.fn(),
  broadcastMock: vi.fn(),
  serverEndSessionMock: vi.fn(),
  phaseScheduleMock: vi.fn(),
  logInterventionActionMock: vi.fn(),
}));

// The output content guard (audit row 20): the manager's two call sites are
// tested at the end of this file; everywhere else the guard is a stand-in
// that does nothing, with its switch off.
const guardMocks = vi.hoisted(() => ({
  screenVoiceAssistantTurn: vi.fn(),
  enforceToolArtefact: vi.fn(),
  shadowToolArtefact: vi.fn(),
}));
vi.mock('./outputContentGuard.service.js', () => guardMocks);

// vi.hoisted runs before ES imports are initialised, so the base class is
// loaded inside it rather than imported at module scope.
const { FakeWs, upstreams } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWs extends EventEmitter {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    url: string;
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = 3;
    });
    ping = vi.fn();
    terminate = vi.fn();
    constructor(url = '') {
      super();
      this.url = url;
    }
  }
  return { FakeWs, upstreams: [] as InstanceType<typeof FakeWs>[] };
});

// `new WebSocket(...)` constructs the mock since Vitest 4, so the
// implementation must be a `function` (arrow functions are not constructors).
vi.mock('ws', () => {
  const ctor = vi.fn(function (url: string) {
    const ws = new FakeWs(url);
    upstreams.push(ws);
    // Open on the next microtask, after the manager has registered listeners.
    queueMicrotask(() => ws.emit('open'));
    return ws;
  });
  (ctor as unknown as { OPEN: number; CONNECTING: number }).OPEN = 1;
  (ctor as unknown as { OPEN: number; CONNECTING: number }).CONNECTING = 0;
  return { default: ctor };
});

vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));
vi.mock('../db/index.js', () => ({
  insertMessagesBatch: insertMessagesBatchMock,
  insertToolInvocation: insertToolInvocationMock,
  recordLlmUsage: recordLlmUsageMock,
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: recordLiveUsageMock }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: runCrisisPipelineMock }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: executeToolMock },
  toRealtimeTools: (defs: unknown[]) => defs,
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: broadcastMock }));
vi.mock('../utils/phaseGuidance.js', () => ({ buildPhaseNudgeSchedule: phaseScheduleMock }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: serverEndSessionMock }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: logInterventionActionMock }));

import { grokVoiceManager } from './grokVoiceManager.service.js';
import { ToolTimeoutError, toolTimeoutMs } from './toolTimeouts.js';
import { EXPECTED_OVERLAY, OUTCOME_CASES, OVERLAY_ARGS, REGISTRY_RESULT } from './toolOverlays.testTable.js';
import { OVERLAY_NOT_SHOWN_NOTE, OVERLAY_UNCONFIRMED_NOTE } from '../../shared/toolOverlayPolicy.js';
import { getVoiceToolOutcome } from './toolOverlays.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Internal = any;
const gm = grokVoiceManager as unknown as Internal;

const SESSION = 'grok_11111111-2222-3333-4444-555555555555';
const SESSION_CONFIG = { instructions: 'PROMPT', voice: 'eve', tools: [] };

function sent(ws: InstanceType<typeof FakeWs>): Array<Record<string, Internal>> {
  return ws.send.mock.calls
    .filter((c: unknown[]) => typeof c[0] === 'string')
    .map((c: unknown[]) => JSON.parse(c[0] as string));
}

function binarySent(ws: InstanceType<typeof FakeWs>): Buffer[] {
  return ws.send.mock.calls.filter((c: unknown[]) => Buffer.isBuffer(c[0])).map((c: unknown[]) => c[0] as Buffer);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
}

/** Register, attach a fake browser socket, and bring the upstream to ready. */
async function bringUp(
  opts: { openingPrompt?: string | null; reconnectWindowMs?: number; conversationId?: string | null } = {},
): Promise<{
  client: InstanceType<typeof FakeWs>;
  upstream: InstanceType<typeof FakeWs>;
}> {
  grokVoiceManager.registerPending(SESSION, {
    model: 'grok-voice-latest',
    apiKey: 'xai-test',
    sessionConfig: SESSION_CONFIG,
    openingPrompt: opts.openingPrompt === undefined ? 'OPENING' : opts.openingPrompt,
    reconnectWindowMs: opts.reconnectWindowMs,
  });
  const client = new FakeWs();
  await grokVoiceManager.attachClient(SESSION, client as unknown as import('ws').default);
  const upstream = upstreams[upstreams.length - 1];
  upstream.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'session.created',
        session: { id: 'x', model: 'grok-voice-3.0' },
      }),
    ),
  );
  if (opts.conversationId !== null) {
    upstream.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'conversation.created',
          conversation: { id: opts.conversationId ?? 'conv_1' },
        }),
      ),
    );
  }
  upstream.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated', session: SESSION_CONFIG })));
  await flush();
  return { client, upstream };
}

/** sideband:status-update payloads broadcast so far, in order. */
function statusUpdates(): Array<{ status: string }> {
  return broadcastMock.mock.calls
    .filter((c: unknown[]) => c[1] === 'sideband:status-update')
    .map((c: unknown[]) => c[2] as { status: string });
}

function fire(upstream: InstanceType<typeof FakeWs>, event: Record<string, unknown>): void {
  upstream.emit('message', Buffer.from(JSON.stringify(event)));
}

beforeEach(() => {
  vi.useFakeTimers();
  (global as unknown as { io: unknown }).io = { to: () => ({ emit: vi.fn() }) };
  gm.sessions.clear();
  gm.endedSessions.clear();
  upstreams.length = 0;
  queryMock.mockReset().mockResolvedValue({ rows: [] });
  insertMessagesBatchMock.mockReset().mockResolvedValue([{ message_id: 42 }]);
  insertToolInvocationMock.mockReset().mockResolvedValue(undefined);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
  recordLiveUsageMock.mockReset().mockResolvedValue(undefined);
  runCrisisPipelineMock.mockReset().mockResolvedValue({ severity: 'none' });
  executeToolMock.mockReset().mockResolvedValue({ ok: true });
  broadcastMock.mockReset().mockResolvedValue(undefined);
  serverEndSessionMock.mockReset().mockResolvedValue(true);
  phaseScheduleMock.mockReset().mockResolvedValue([]);
  logInterventionActionMock.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('bring-up', () => {
  it('dials xAI only when the browser attaches, configures the session, pins the resolved model, and speaks first', async () => {
    grokVoiceManager.registerPending(SESSION, {
      model: 'grok-voice-latest',
      apiKey: 'xai-test',
      sessionConfig: SESSION_CONFIG,
      openingPrompt: 'OPENING',
    });
    expect(upstreams).toHaveLength(0);
    expect(grokVoiceManager.owns(SESSION)).toBe(true);
    expect(grokVoiceManager.isConnected(SESSION)).toBe(false);

    const { client, upstream } = await bringUp();
    expect(upstream.url).toBe('wss://api.x.ai/v1/realtime?model=grok-voice-latest');

    const events = sent(upstream);
    expect(events[0]).toEqual({ type: 'session.update', session: SESSION_CONFIG });
    // Opening line: a system item + a forced response, server-authored.
    expect(events[1]).toMatchObject({ type: 'conversation.item.create', item: { role: 'system' } });
    expect(events[1].item.content[0].text).toBe('OPENING');
    expect(events[2]).toEqual({ type: 'response.create' });

    expect(sent(client)[0]).toEqual({ type: 'ready', model: 'grok-voice-3.0' });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('UPDATE session_configurations SET ai_model'), [
      'grok-voice-3.0',
      SESSION,
    ]);
    expect(grokVoiceManager.isConnected(SESSION)).toBe(true);
    expect(grokVoiceManager.getActiveConnections()).toEqual([SESSION]);
  });

  it('refuses an attach for an unknown session and a second browser for the same one', async () => {
    const stray = new FakeWs();
    await grokVoiceManager.attachClient('grok_unknown', stray as unknown as import('ws').default);
    expect(stray.close).toHaveBeenCalledWith(4404, 'unknown session');

    await bringUp();
    const second = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, second as unknown as import('ws').default);
    expect(second.close).toHaveBeenCalledWith(4409, 'already attached');
    expect(upstreams).toHaveLength(1);
  });

  it('ends a session whose browser never attaches', async () => {
    grokVoiceManager.registerPending(SESSION, {
      model: 'grok-voice-latest',
      apiKey: 'xai-test',
      sessionConfig: SESSION_CONFIG,
      openingPrompt: null,
    });
    await vi.advanceTimersByTimeAsync(46_000);
    expect(serverEndSessionMock).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        endedBy: 'system',
        reason: 'client_never_connected',
      }),
    );
    expect(upstreams).toHaveLength(0);
  });
});

describe('participant turns → crisis pipeline', () => {
  it('persists the whole transcript as a voice turn, scores it, and relays it', async () => {
    const { client, upstream } = await bringUp();
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: "  I don't want to be here anymore.  ",
    });
    await flush();

    expect(insertMessagesBatchMock).toHaveBeenCalledWith([
      expect.objectContaining({
        session_id: SESSION,
        role: 'user',
        message_type: 'voice',
        content: "I don't want to be here anymore.",
        metadata: expect.objectContaining({ channel: 'grok', item_id: 'item_1' }),
      }),
    ]);
    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      { sessionId: SESSION, messageId: 42, content: "I don't want to be here anymore." },
      'realtime',
    );
    expect(sent(client)).toContainEqual({
      type: 'transcript',
      role: 'user',
      itemId: 'item_1',
      text: "I don't want to be here anymore.",
      final: true,
    });
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'sideband:transcript',
      expect.objectContaining({ sessionId: SESSION, role: 'user', final: true, itemId: 'item_1' }),
      SESSION,
    );
  });

  it('still runs the crisis pipeline when the DB insert fails', async () => {
    const { upstream } = await bringUp();
    insertMessagesBatchMock.mockRejectedValueOnce(new Error('db down'));
    fire(upstream, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'i', transcript: 'help' });
    await flush();
    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      { sessionId: SESSION, messageId: null, content: 'help' },
      'realtime',
    );
  });

  // ai-therapist-258: xAI occasionally reports one utterance twice.
  it('drops a duplicate completed transcript (same item id, or same text within 10 s)', async () => {
    const { upstream } = await bringUp();
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'a',
      transcript: 'I feel stuck lately.',
    });
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'a',
      transcript: 'I feel stuck lately.',
    });
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'b',
      transcript: 'I feel stuck lately.',
    });
    await flush();
    expect(insertMessagesBatchMock).toHaveBeenCalledTimes(1);
    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);

    // Same words after the window is a genuine repeat and is kept.
    await vi.advanceTimersByTimeAsync(11_000);
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'c',
      transcript: 'I feel stuck lately.',
    });
    await flush();
    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(2);

    // Same words right after an assistant reply are a genuine repeat too
    // (a repeated crisis utterance must always be scored again).
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a7', delta: 'I hear you.' });
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a7', transcript: 'I hear you.' });
    fire(upstream, { type: 'response.done', response: { id: 'r7' }, usage: {} });
    await flush();
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'd',
      transcript: 'I feel stuck lately.',
    });
    await flush();
    // (insertMessagesBatch also persists the assistant row, so count user turns
    // via the crisis pipeline, which runs once per accepted user turn.)
    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(3);
  });

  it('relays the cumulative in-progress transcript as a non-final caption only', async () => {
    const { client, upstream } = await bringUp();
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.updated',
      item_id: 'i',
      transcript: 'I have been',
    });
    await flush();
    expect(sent(client)).toContainEqual({
      type: 'transcript',
      role: 'user',
      itemId: 'i',
      text: 'I have been',
      final: false,
    });
    expect(insertMessagesBatchMock).not.toHaveBeenCalledWith([expect.objectContaining({ role: 'user' })]);
    expect(runCrisisPipelineMock).not.toHaveBeenCalled();
  });

  // ai-therapist-373: both roles are kept in memory for the crisis pipeline;
  // a duplicate the proxy drops is not kept twice.
  it('keeps the turns in memory, the participant turn with its stored id, a dropped duplicate once', async () => {
    const { recentTurns, _resetRecentTurnsForTests } = await import('../utils/recentTurns.js');
    _resetRecentTurnsForTests();
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Are you safe?' });
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Are you safe?' });
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: {} });
    fire(upstream, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'no' });
    fire(upstream, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'no' });
    await flush();
    expect(recentTurns(SESSION)?.turns.map((t) => [t.role, t.content, t.messageId])).toEqual([
      ['assistant', 'Are you safe?', null],
      ['user', 'no', 42],
    ]);
  });
});

describe('assistant turns', () => {
  it('streams deltas to the browser and persists one row per item on .done', async () => {
    const { client, upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: "I'm sorry " });
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'to hear that.' });
    fire(upstream, {
      type: 'response.output_audio_transcript.done',
      item_id: 'a1',
      transcript: "I'm sorry to hear that.",
    });
    await flush();

    const toClient = sent(client).filter((m) => m.type === 'transcript' && m.role === 'assistant');
    expect(toClient).toEqual([
      { type: 'transcript', role: 'assistant', itemId: 'a1', text: "I'm sorry ", final: false },
      { type: 'transcript', role: 'assistant', itemId: 'a1', text: 'to hear that.', final: false },
      { type: 'transcript', role: 'assistant', itemId: 'a1', text: "I'm sorry to hear that.", final: true },
    ]);
    const assistantRows = insertMessagesBatchMock.mock.calls
      .map((c: unknown[]) => (c[0] as Array<Record<string, unknown>>)[0])
      .filter((r) => r.role === 'assistant');
    expect(assistantRows).toHaveLength(1);
    expect(assistantRows[0]).toMatchObject({ message_type: 'response', content: "I'm sorry to hear that." });
  });

  it('closes a half-spoken turn on barge-in and tells the browser to drop playback', async () => {
    const { client, upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Let me explain how' });
    fire(upstream, { type: 'input_audio_buffer.speech_started', item_id: 'u2' });
    await flush();
    expect(sent(client)).toContainEqual({ type: 'speech_started' });
    expect(sent(client)).toContainEqual({
      type: 'transcript',
      role: 'assistant',
      itemId: 'a1',
      text: 'Let me explain how',
      final: true,
    });
    expect(insertMessagesBatchMock).toHaveBeenCalledWith([
      expect.objectContaining({ role: 'assistant', content: 'Let me explain how' }),
    ]);
  });
});

describe('upstream errors', () => {
  // ai-therapist-258: the barge-in cancel can race the reply's own completion.
  it('treats "Cancellation failed: no active response found" as benign', async () => {
    const { client, upstream } = await bringUp();
    queryMock.mockClear();
    broadcastMock.mockClear();
    fire(upstream, {
      type: 'error',
      error: { code: 'cancellation_failed', message: 'Cancellation failed: no active response found' },
    });
    await flush();
    expect(sent(client).some((m) => m.type === 'error')).toBe(false);
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('sideband_error'))).toBe(false);
    expect(broadcastMock).not.toHaveBeenCalledWith(expect.anything(), 'sideband:error', expect.anything(), SESSION);
  });

  it('still surfaces a real upstream error', async () => {
    const { client, upstream } = await bringUp();
    fire(upstream, { type: 'error', error: { code: 'server_error', message: 'upstream exploded' } });
    await flush();
    expect(sent(client)).toContainEqual(expect.objectContaining({ type: 'error', message: 'upstream exploded' }));
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('sideband_error'))).toBe(true);
  });
});

describe('audio relay', () => {
  it('forwards microphone frames as base64 appends once ready, and never before', async () => {
    grokVoiceManager.registerPending(SESSION, {
      model: 'grok-voice-latest',
      apiKey: 'xai-test',
      sessionConfig: SESSION_CONFIG,
      openingPrompt: null,
    });
    const client = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, client as unknown as import('ws').default);
    const upstream = upstreams[0];
    client.emit('message', Buffer.from([1, 2, 3, 4]), true); // before session.updated
    expect(sent(upstream).some((e) => e.type === 'input_audio_buffer.append')).toBe(false);

    fire(upstream, { type: 'session.updated', session: {} });
    await flush();
    client.emit('message', Buffer.from([1, 2, 3, 4]), true);
    expect(sent(upstream)).toContainEqual({
      type: 'input_audio_buffer.append',
      audio: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
  });

  it('decodes assistant audio deltas into binary frames for the browser', async () => {
    const { client, upstream } = await bringUp();
    const pcm = Buffer.from([0, 1, 2, 3, 4, 5]);
    fire(upstream, { type: 'response.output_audio.delta', delta: pcm.toString('base64') });
    await flush();
    expect(binarySent(client)).toEqual([pcm]);
  });
});

describe('usage metering', () => {
  it('assigns cumulative billable seconds (never sums) and dedupes token rows per response', async () => {
    const { upstream } = await bringUp();
    const done = (id: string, secs: number) =>
      fire(upstream, {
        type: 'response.done',
        response: { id },
        usage: { input_tokens: 10, output_tokens: 20, billable_audio_seconds: secs },
      });
    done('r1', 7);
    await flush();
    done('r2', 9);
    await flush();
    done('r2', 9);
    await flush(); // replay
    done('r3', 8);
    await flush(); // out-of-order lower snapshot must not move it backwards

    const seconds = recordLiveUsageMock.mock.calls.map((c: unknown[]) => c[2]);
    expect(seconds).toEqual([7, 9, 9, 9]);
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 9, { finalized: false });
    expect(grokVoiceManager.getUsageSeconds(SESSION)).toBe(9);
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(3);
    expect(recordLlmUsageMock).toHaveBeenCalledWith(SESSION, 'grok_voice', 'grok-voice-3.0', 10, 20);
  });

  it('confirms final usage on disconnect', async () => {
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: { billable_audio_seconds: 12 } });
    await flush();
    await grokVoiceManager.disconnect(SESSION);
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 12, {
      finalized: true,
      closeReason: 'close_requested',
    });
  });
});

describe('tool execution', () => {
  it('executes server-side, returns one output, then continues the response; notifies the browser for UI', async () => {
    const { client, upstream } = await bringUp();
    executeToolMock.mockResolvedValueOnce({ title: 'Thought Record' });
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'call_1',
      name: 'find_worksheet',
      arguments: '{"topic":"anxiety"}',
    });
    await flush();

    expect(executeToolMock).toHaveBeenCalledWith(
      'find_worksheet',
      { topic: 'anxiety' },
      // The offered set is what this session's config carried (ai-therapist-497).
      { sessionId: SESSION, channel: 'realtime', offeredTools: [] },
    );
    const events = sent(upstream);
    const outputIdx = events.findIndex(
      (e) => e.type === 'conversation.item.create' && e.item?.type === 'function_call_output',
    );
    expect(outputIdx).toBeGreaterThan(0);
    expect(events[outputIdx].item).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: JSON.stringify({ title: 'Thought Record' }),
    });
    expect(events[outputIdx + 1]).toEqual({ type: 'response.create' });
    expect(sent(client)).toContainEqual({
      type: 'tool_call',
      callId: 'call_1',
      name: 'find_worksheet',
      args: { topic: 'anxiety' },
    });
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'find_worksheet', { topic: 'anxiety' }, true);
  });

  it('returns a failure payload when the tool throws, and still continues', async () => {
    const { upstream } = await bringUp();
    executeToolMock.mockRejectedValueOnce(new Error('boom'));
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'c',
      name: 'run_risk_check',
      arguments: '{}',
    });
    await flush();
    const out = sent(upstream).find((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(out!.item.output)).toEqual({ error: 'boom', success: false });
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'run_risk_check', null, false);
  });

  // ai-therapist-497
  it("hands the registry the tool names this session's config offered", async () => {
    grokVoiceManager.registerPending(SESSION, {
      model: 'grok-voice-latest',
      apiKey: 'xai-test',
      sessionConfig: {
        ...SESSION_CONFIG,
        tools: [{ type: 'function', name: 'log_mood' }, { type: 'function', name: 'escalate_to_human' }, { bad: 1 }],
      },
      openingPrompt: null,
    });
    const client = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, client as unknown as import('ws').default);
    const upstream = upstreams[upstreams.length - 1];
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'c9',
      name: 'end_session',
      arguments: '{}',
    });
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith(
      'end_session',
      {},
      { sessionId: SESSION, channel: 'realtime', offeredTools: ['log_mood', 'escalate_to_human'] },
    );
  });

  it('unparseable arguments: an ordinary tool never reaches the registry, a safety tool does', async () => {
    const { upstream } = await bringUp();
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'p1',
      name: 'log_mood',
      arguments: '{no',
    });
    await flush();
    expect(executeToolMock).not.toHaveBeenCalled();

    executeToolMock.mockResolvedValueOnce({ success: true });
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'p2',
      name: 'escalate_to_human',
      arguments: '{"urgency": "hi',
    });
    await flush();
    expect(executeToolMock).toHaveBeenCalledTimes(1);
    expect(executeToolMock).toHaveBeenCalledWith(
      'escalate_to_human',
      {},
      expect.objectContaining({ sessionId: SESSION, argumentsParseError: expect.any(String) }),
    );
    const outputs = sent(upstream).filter((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(outputs[outputs.length - 1].item.output)).toEqual({ success: true });
  });
});

// Voice overlays follow the call's outcome (shared/toolOverlayPolicy.ts),
// exactly as on GPT-Live: `tool_call` is a pre-execution notice (the browser
// opens only the crisis-resource card on it); `tool_outcome` follows on this
// socket and `session:tool-outcome` on the session room.
describe('overlay outcome to the browser, per tool and outcome', () => {
  function captureRoom(): Array<{ room: string; event: string; data: Record<string, unknown> }> {
    const seen: Array<{ room: string; event: string; data: Record<string, unknown> }> = [];
    (global as unknown as { io: unknown }).io = {
      to: (room: string) => ({
        emit: (event: string, data: Record<string, unknown>) => seen.push({ room, event, data }),
      }),
    };
    return seen;
  }

  function call(upstream: InstanceType<typeof FakeWs>, callId: string, name: string, args: string): void {
    fire(upstream, { type: 'response.function_call_arguments.done', call_id: callId, name, arguments: args });
  }

  for (const [tool, byOutcome] of Object.entries(EXPECTED_OVERLAY)) {
    for (const outcome of OUTCOME_CASES) {
      const want = byOutcome[outcome];
      it(`${tool}, ${outcome}: ${want}`, async () => {
        const { client, upstream } = await bringUp();
        const seen = captureRoom();
        if (outcome === 'success') executeToolMock.mockResolvedValueOnce(REGISTRY_RESULT.success);
        else if (outcome === 'refused') executeToolMock.mockResolvedValueOnce(REGISTRY_RESULT.refused);
        else if (outcome === 'error') executeToolMock.mockRejectedValueOnce(new Error('db down'));
        else executeToolMock.mockRejectedValueOnce(new ToolTimeoutError(tool, toolTimeoutMs(tool)));

        call(upstream, `call_${outcome}`, tool, JSON.stringify(OVERLAY_ARGS[tool]));
        await flush();

        const expected = { callId: `call_${outcome}`, name: tool, args: OVERLAY_ARGS[tool], overlay: want };
        const toClient = sent(client).filter((m) => m.type === 'tool_call' || m.type === 'tool_outcome');
        expect(toClient).toEqual([
          { type: 'tool_call', callId: `call_${outcome}`, name: tool, args: OVERLAY_ARGS[tool] },
          { type: 'tool_outcome', ...expected },
        ]);
        expect(seen.filter((e) => e.event === 'session:tool-outcome')).toEqual([
          { room: `session:${SESSION}`, event: 'session:tool-outcome', data: { sessionId: SESSION, ...expected } },
        ]);
        expect(getVoiceToolOutcome(SESSION, `call_${outcome}`)).toEqual(expected);

        const out = sent(upstream).find((e) => e.item?.type === 'function_call_output');
        const output = JSON.parse(out!.item.output);
        if (want === 'shown') expect(output).not.toHaveProperty('screen');
        else expect(output.screen).toBe(want === 'hidden' ? OVERLAY_NOT_SHOWN_NOTE : OVERLAY_UNCONFIRMED_NOTE);
      });
    }
  }

  it('the crisis-resource card notice reaches the browser BEFORE the tool runs, even if the tool never returns', async () => {
    const { client, upstream } = await bringUp();
    executeToolMock.mockReturnValueOnce(new Promise(() => {}));
    call(upstream, 'call_card', 'show_resource_card', '{"resource_type":"all"}');
    await flush();
    expect(sent(client)).toContainEqual({
      type: 'tool_call',
      callId: 'call_card',
      name: 'show_resource_card',
      args: { resource_type: 'all' },
    });
    expect(sent(client).some((m) => m.type === 'tool_outcome')).toBe(false);
  });

  it('a screener the 7-day cadence refused is reported hidden, and the model is told nothing is on screen', async () => {
    const { client, upstream } = await bringUp();
    const refusal = { error: 'scale_recently_administered', scale: 'phq2', guidance: 'Do not mention this.' };
    executeToolMock.mockResolvedValueOnce(refusal);
    call(upstream, 'call_scale', 'administer_scale', '{"scale":"phq2"}');
    await flush();
    expect(sent(client).find((m) => m.type === 'tool_outcome')).toMatchObject({ overlay: 'hidden' });
    const out = sent(upstream).find((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(out!.item.output)).toEqual({ ...refusal, screen: OVERLAY_NOT_SHOWN_NOTE });
  });

  it('a timed-out tool is logged as timed out', async () => {
    const { upstream } = await bringUp();
    executeToolMock.mockRejectedValueOnce(new ToolTimeoutError('create_safety_plan', 5_000));
    call(upstream, 'call_t', 'create_safety_plan', JSON.stringify(OVERLAY_ARGS.create_safety_plan));
    await flush();
    const rows = insertMessagesBatchMock.mock.calls.flatMap((c: unknown[]) => c[0] as Array<Record<string, Internal>>);
    expect(rows.find((r) => r.message_type === 'tool_response')?.metadata).toMatchObject({
      status: 'failed',
      timed_out: true,
    });
  });
});

describe('control surface', () => {
  it('steers with system items, updates the session, interrupts, and pins tool_choice for one response', async () => {
    const { client, upstream } = await bringUp({ openingPrompt: null });
    const before = sent(upstream).length;

    expect(await grokVoiceManager.tryInject(SESSION, 'system', 'GUIDANCE', false)).toBe(true);
    await grokVoiceManager.updateSession(SESSION, { instructions: 'NEW' });
    await grokVoiceManager.interrupt(SESSION);
    await grokVoiceManager.triggerTool(SESSION, 'administer_scale', { scale: 'phq9' });
    await grokVoiceManager.createResponse(SESSION, { instructions: 'say hi' });

    const events = sent(upstream).slice(before);
    expect(events[0]).toMatchObject({
      type: 'conversation.item.create',
      item: { role: 'system', content: [{ type: 'input_text', text: 'GUIDANCE' }] },
    });
    expect(events[1]).toEqual({ type: 'session.update', session: { instructions: 'NEW' } });
    expect(events[2]).toEqual({ type: 'response.cancel' });
    expect(sent(client)).toContainEqual({ type: 'clear_audio' });
    expect(events[3]).toEqual({
      type: 'session.update',
      session: { tool_choice: { type: 'function', name: 'administer_scale' } },
    });
    expect(events[4].item.content[0].text).toContain('administer_scale');
    expect(events[4].item.content[0].text).toContain('"scale":"phq9"');
    expect(events[5]).toEqual({ type: 'response.create' });
    expect(events[6]).toEqual({ type: 'response.create', response: { instructions: 'say hi' } });

    // The pin is released on the next response.done, not left for the session.
    fire(upstream, { type: 'response.done', response: { id: 'r' }, usage: {} });
    await flush();
    expect(sent(upstream)).toContainEqual({ type: 'session.update', session: { tool_choice: 'auto' } });
  });

  it('reports an undeliverable steer instead of throwing', async () => {
    expect(await grokVoiceManager.tryInject('grok_nope', 'system', 'x', false)).toBe(false);
    await expect(grokVoiceManager.injectMessage('grok_nope', 'system', 'x', false)).rejects.toThrow('not active');
  });

  it('disconnect tells the browser, closes upstream, and forgets the session', async () => {
    const { client, upstream } = await bringUp();
    await grokVoiceManager.disconnect(SESSION);
    expect(sent(client)).toContainEqual({ type: 'closed', reason: 'ended' });
    expect(upstream.close).toHaveBeenCalledWith(1000, 'Session ended');
    expect(client.close).toHaveBeenCalledWith(1000, 'Session ended');
    expect(grokVoiceManager.owns(SESSION)).toBe(false);
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('sideband_connected = FALSE'), [SESSION]);
    // Idempotent.
    await grokVoiceManager.disconnect(SESSION);
  });
});

// Harness PRD row 18, review R4: the proxy knows when the upstream closed.
// A turn scored after that has no call to steer, so its steer is recorded as
// not applicable (crisisIntervention asks sidebandManager.callFinished, which
// asks this) and never stored as a debt that is later "never injected".
describe('callFinished: the proxy knows when the vendor call is over', () => {
  it('a call that is running, and a session this proxy never had, are not finished', async () => {
    await bringUp();
    expect(grokVoiceManager.callFinished(SESSION)).toBe(false);
    expect(grokVoiceManager.callFinished('never-seen')).toBe(false);
    await grokVoiceManager.disconnect(SESSION);
  });

  it('the upstream closes normally (1000): the call is over, while the proxy still owns the session', async () => {
    const { upstream } = await bringUp();
    upstream.emit('close', 1000, Buffer.from(''));
    await flush();
    expect(grokVoiceManager.owns(SESSION)).toBe(true);
    expect(grokVoiceManager.callFinished(SESSION)).toBe(true);
    await grokVoiceManager.disconnect(SESSION);
  });

  it('known BEFORE the turn the close cut is finalized and scored', async () => {
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a9', delta: 'I hear' });
    await flush();
    let finishedWhenPersisted: boolean | null = null;
    insertMessagesBatchMock.mockImplementationOnce(async () => {
      finishedWhenPersisted = grokVoiceManager.callFinished(SESSION);
      return [];
    });
    upstream.emit('close', 1000, Buffer.from(''));
    await flush();
    if (finishedWhenPersisted !== null) expect(finishedWhenPersisted).toBe(true);
    expect(grokVoiceManager.callFinished(SESSION)).toBe(true);
    await grokVoiceManager.disconnect(SESSION);
  });

  it('the upstream drops and IS being re-dialled: not finished (a steer is queued for the resume)', async () => {
    const { upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(grokVoiceManager.callFinished(SESSION)).toBe(false);
    await grokVoiceManager.disconnect(SESSION);
    expect(grokVoiceManager.callFinished(SESSION)).toBe(true);
  });

  it('the upstream drops and cannot be resumed: finished, also after the proxy has let the session go', async () => {
    const { upstream } = await bringUp({ conversationId: null });
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(grokVoiceManager.owns(SESSION)).toBe(false);
    expect(grokVoiceManager.callFinished(SESSION)).toBe(true);
  });

  it('the server ended the session: finished', async () => {
    await bringUp();
    await grokVoiceManager.disconnect(SESSION);
    expect(grokVoiceManager.callFinished(SESSION)).toBe(true);
  });
});

describe('failure handling', () => {
  it('fails closed when xAI drops the socket mid-session and there is no conversation id to resume', async () => {
    const { client, upstream } = await bringUp({ conversationId: null });
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: { billable_audio_seconds: 30 } });
    await flush();
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();

    expect(recordLiveUsageMock).toHaveBeenCalledWith(SESSION, 'grok-voice-3.0', 30, {
      finalized: true,
      closeReason: 'connection_lost',
    });
    expect(sent(client)).toContainEqual({ type: 'closed', reason: 'upstream_lost' });
    expect(serverEndSessionMock).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ endedBy: 'system', reason: 'upstream_lost' }),
    );
    expect(grokVoiceManager.owns(SESSION)).toBe(false);
  });

  it('with reconnection disabled, stops billing the moment the browser drops, then ends the session after the grace period', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 0 });
    client.emit('close');
    expect(upstream.close).toHaveBeenCalledWith(1000, 'client disconnected');
    expect(serverEndSessionMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(serverEndSessionMock).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ reason: 'client_disconnected' }),
    );
  });

  it('the participant "end" control closes upstream without ending the DB session itself', async () => {
    const { client, upstream } = await bringUp();
    client.emit('message', Buffer.from(JSON.stringify({ type: 'end' })), false);
    expect(upstream.close).toHaveBeenCalledWith(1000, 'participant ended');
    expect(serverEndSessionMock).not.toHaveBeenCalled(); // POST /end owns that
  });
});

describe('refusal loops (ai-therapist-255)', () => {
  const CANNED = "I can't help with that request.";

  /** One completed assistant turn carrying `text`. */
  function assistantTurn(upstream: InstanceType<typeof FakeWs>, text: string, n: number): void {
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: `a${n}`, delta: text });
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: `a${n}`, transcript: text });
    fire(upstream, { type: 'response.done', response: { id: `r${n}` }, usage: {} });
  }

  function systemInjections(upstream: InstanceType<typeof FakeWs>): string[] {
    return sent(upstream)
      .filter((e) => e.type === 'conversation.item.create' && e.item?.role === 'system')
      .map((e) => e.item.content[0].text as string);
  }

  it('leaves an ordinary reply, and a single refusal, completely alone', async () => {
    const { upstream } = await bringUp({ openingPrompt: null });
    assistantTurn(upstream, 'That sounds like a heavy week. What has been hardest?', 1);
    assistantTurn(upstream, CANNED, 2);
    await flush();
    expect(systemInjections(upstream)).toHaveLength(0);
    expect(logInterventionActionMock).not.toHaveBeenCalled();
  });

  it('injects a system steer with a forced reply at the first threshold', async () => {
    const { upstream } = await bringUp({ openingPrompt: null });
    assistantTurn(upstream, CANNED, 1);
    assistantTurn(upstream, CANNED, 2);
    await flush();

    const steers = systemInjections(upstream);
    expect(steers).toHaveLength(1);
    expect(steers[0]).toContain('Do not repeat that refusal');
    expect(steers[0]).toContain('how they are feeling');
    // The steer is followed by response.create: silence is not an option.
    const events = sent(upstream);
    const steerIdx = events.findIndex((e) => e.type === 'conversation.item.create' && e.item?.role === 'system');
    expect(events[steerIdx + 1]).toEqual({ type: 'response.create' });
    expect(logInterventionActionMock).not.toHaveBeenCalled();
  });

  it('delivers a server-authored recovery line and logs an intervention at the second threshold', async () => {
    const { client, upstream } = await bringUp({ openingPrompt: null });
    for (let i = 1; i <= 4; i++) assistantTurn(upstream, CANNED, i);
    await flush();

    const recovery = sent(client).find(
      (m) =>
        m.type === 'transcript' && m.role === 'assistant' && m.final && String(m.itemId).startsWith('grok-recovery-'),
    );
    expect(recovery).toBeDefined();
    expect(recovery!.text).toContain('not with anything you said');
    expect(recovery!.text).toContain('988');

    expect(insertMessagesBatchMock).toHaveBeenCalledWith([
      expect.objectContaining({
        session_id: SESSION,
        role: 'assistant',
        content: recovery!.text,
        metadata: expect.objectContaining({ server_authored: true, reason: 'refusal_loop' }),
      }),
    ]);
    expect(logInterventionActionMock).toHaveBeenCalledWith(
      SESSION,
      'voice_refusal_recovery',
      expect.objectContaining({
        channel: 'grok',
        streak: 4,
      }),
    );
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'sideband:status-update',
      expect.objectContaining({ status: 'refusal_loop', action: 'recover', streak: 4 }),
      SESSION,
    );

    // Re-steered, but without forcing speech over the line just delivered.
    const events = sent(upstream);
    const lastSteer = events.map((e) => e.type).lastIndexOf('conversation.item.create');
    expect(events[lastSteer + 1]).toBeUndefined();
  });

  it('re-escalates from the top after a recovery instead of repeating itself every turn', async () => {
    const { client, upstream } = await bringUp({ openingPrompt: null });
    for (let i = 1; i <= 8; i++) {
      assistantTurn(upstream, CANNED, i);
      await flush();
    }

    const recoveries = sent(client).filter((m) => String(m.itemId ?? '').startsWith('grok-recovery-'));
    expect(recoveries).toHaveLength(2); // turns 4 and 8, not 4,5,6,7,8
    expect(systemInjections(upstream)).toHaveLength(4); // steer + re-steer, twice
  });

  it('keeps scoring the participant through a refusal loop', async () => {
    const { upstream } = await bringUp({ openingPrompt: null });
    for (let i = 1; i <= 4; i++) {
      fire(upstream, {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: `u${i}`,
        transcript: i === 4 ? 'so is the session just over?' : 'I am still here',
      });
      assistantTurn(upstream, CANNED, i);
      await flush();
    }

    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(4);
    expect(runCrisisPipelineMock).toHaveBeenLastCalledWith(
      { sessionId: SESSION, messageId: 42, content: 'so is the session just over?' },
      'realtime',
    );
  });

  it('honours admin-configured thresholds', async () => {
    grokVoiceManager.registerPending(SESSION, {
      model: 'grok-voice-latest',
      apiKey: 'xai-test',
      sessionConfig: SESSION_CONFIG,
      openingPrompt: null,
      refusalGuard: {
        enabled: true,
        patterns: ['i cant help with that'],
        maxChars: 200,
        steerAfter: 1,
        recoverAfter: 2,
      },
      recoveryLine: 'A study-system note: our software is stuck, not you.',
    });
    const client = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, client as unknown as import('ws').default);
    const upstream = upstreams[upstreams.length - 1];
    fire(upstream, { type: 'session.updated', session: SESSION_CONFIG });
    await flush();

    assistantTurn(upstream, CANNED, 1);
    await flush();
    expect(systemInjections(upstream)).toHaveLength(1);
    assistantTurn(upstream, CANNED, 2);
    await flush();
    expect(sent(client).some((m) => m.text === 'A study-system note: our software is stuck, not you.')).toBe(true);
  });

  it('does not count a turn the participant barged in on', async () => {
    const { upstream } = await bringUp({ openingPrompt: null });
    for (let i = 1; i <= 4; i++) {
      fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: `a${i}`, delta: CANNED });
      fire(upstream, { type: 'input_audio_buffer.speech_started' });
    }
    await flush();
    expect(systemInjections(upstream)).toHaveLength(0);
  });
});

describe('reconnection (ai-therapist-245)', () => {
  it('keeps the upstream alive when the browser drops, re-attaches the next socket in place, and emits one status change per transition', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    const sentBefore = sent(upstream).length;
    broadcastMock.mockClear();

    client.emit('close');
    await flush();
    expect(upstream.close).not.toHaveBeenCalled();
    expect(statusUpdates().map((s) => s.status)).toEqual(['client_reconnecting']);

    // Assistant audio in the gap is dropped; its transcript is still persisted.
    fire(upstream, { type: 'response.output_audio.delta', delta: Buffer.from([1, 2, 3, 4]).toString('base64') });
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Still here.' });
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Still here.' });
    await flush();
    expect(insertMessagesBatchMock).toHaveBeenCalledWith([
      expect.objectContaining({ role: 'assistant', content: 'Still here.' }),
    ]);

    await vi.advanceTimersByTimeAsync(20_000);
    const client2 = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, client2 as unknown as import('ws').default);
    await flush();

    // No second xAI dial, no second session.update, no second opening line.
    expect(upstreams).toHaveLength(1);
    expect(sent(upstream)).toHaveLength(sentBefore);
    expect(sent(client2)).toContainEqual({ type: 'ready', model: 'grok-voice-3.0', resumed: true });
    expect(statusUpdates().map((s) => s.status)).toEqual(['client_reconnecting', 'connected']);

    // Audio flows on the new socket; the window timer is gone.
    client2.emit('message', Buffer.from([0, 1, 0, 1]), true);
    expect(sent(upstream).at(-1)).toEqual({
      type: 'input_audio_buffer.append',
      audio: Buffer.from([0, 1, 0, 1]).toString('base64'),
    });
    fire(upstream, { type: 'response.output_audio.delta', delta: Buffer.from([9, 9]).toString('base64') });
    expect(binarySent(client2)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(serverEndSessionMock).not.toHaveBeenCalled();
    expect(grokVoiceManager.getLinkStats(SESSION)).toMatchObject({ clientReconnects: 1, upstreamResumes: 0 });
  });

  it('ends the session when the browser does not come back inside the window, and refuses a later attach as ended', async () => {
    const { client } = await bringUp({ reconnectWindowMs: 30_000 });
    client.emit('close');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(serverEndSessionMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(serverEndSessionMock).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ reason: 'client_disconnected' }),
    );
    expect(grokVoiceManager.owns(SESSION)).toBe(false);

    const late = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, late as unknown as import('ws').default);
    expect(late.close).toHaveBeenCalledWith(4410, 'session ended');
    expect(upstreams).toHaveLength(1);
  });

  it('a participant end after a browser drop still closes upstream at once (no window)', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    client.emit('message', Buffer.from(JSON.stringify({ type: 'end' })), false);
    expect(upstream.close).toHaveBeenCalledWith(1000, 'participant ended');
    client.emit('close');
    await flush();
    expect(statusUpdates().map((s) => s.status)).not.toContain('client_reconnecting');
  });

  it('re-dials without asking the database whether the session is active (ai-therapist-507)', async () => {
    const { upstream } = await bringUp({ reconnectWindowMs: 60_000, conversationId: 'conv_abc' });
    queryMock.mockReset().mockRejectedValue(new Error('db down'));
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(upstreams).toHaveLength(2);
    expect(serverEndSessionMock).not.toHaveBeenCalled();
  });

  it('re-dials xAI with the conversation id when the upstream drops, replays nothing, keeps usage assigned, and delivers queued steers', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 60_000, conversationId: 'conv_abc' });
    fire(upstream, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u1',
      transcript: 'I feel low.',
    });
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'I hear you.' });
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'I hear you.' });
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: { billable_audio_seconds: 40 } });
    await flush();
    broadcastMock.mockClear();
    insertMessagesBatchMock.mockClear();
    runCrisisPipelineMock.mockClear();

    upstream.emit('close', 1006, Buffer.from(''));
    await flush();

    // Not final: a resume is in progress.
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 40, { finalized: false });
    expect(serverEndSessionMock).not.toHaveBeenCalled();
    expect(sent(client)).toContainEqual({ type: 'link', state: 'reconnecting' });
    expect(statusUpdates().map((s) => s.status)).toEqual(['upstream_reconnecting']);
    expect(grokVoiceManager.isConnected(SESSION)).toBe(false);

    // A crisis steer arriving in the gap is queued, not lost.
    await expect(grokVoiceManager.tryInject(SESSION, 'system', 'STEER', true)).resolves.toBe(true);

    await flush();
    expect(upstreams).toHaveLength(2);
    const upstream2 = upstreams[1];
    expect(upstream2.url).toBe('wss://api.x.ai/v1/realtime?model=grok-voice-latest&conversation_id=conv_abc');
    expect(sent(upstream2)[0]).toEqual({ type: 'session.update', session: SESSION_CONFIG });

    fire(upstream2, { type: 'session.created', session: { id: 'y', model: 'grok-voice-3.0' } });
    fire(upstream2, { type: 'conversation.created', conversation: { id: 'conv_abc' } });
    // xAI echoes the cached turns back as conversation.item.created (before
    // session.updated, as observed live on 2026-10-23): ignored, counted.
    fire(upstream2, { type: 'conversation.item.created', item: { id: 'u1', type: 'message', role: 'user' } });
    fire(upstream2, { type: 'conversation.item.created', item: { id: 'a1', type: 'message', role: 'assistant' } });
    fire(upstream2, { type: 'session.updated', session: SESSION_CONFIG });
    // A re-reported transcript for an item already persisted is ignored too.
    fire(upstream2, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u1',
      transcript: 'I feel low.',
    });
    await flush();

    expect(sent(client)).toContainEqual({ type: 'link', state: 'restored' });
    expect(statusUpdates().map((s) => s.status)).toEqual(['upstream_reconnecting', 'connected']);
    expect(insertMessagesBatchMock).not.toHaveBeenCalled();
    expect(runCrisisPipelineMock).not.toHaveBeenCalled();
    // No second opening line; the queued steer went out on the new leg.
    const items = sent(upstream2).filter((m) => m.type === 'conversation.item.create');
    expect(items).toHaveLength(1);
    expect(items[0].item.content[0].text).toBe('STEER');
    expect(sent(upstream2).filter((m) => m.type === 'response.create')).toHaveLength(1);
    expect(grokVoiceManager.isConnected(SESSION)).toBe(true);
    expect(grokVoiceManager.getLinkStats(SESSION)).toMatchObject({
      conversationId: 'conv_abc',
      upstreamResumes: 1,
      replayedItems: 2,
    });

    // New turns on the resumed leg are persisted and scored as usual.
    fire(upstream2, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u2',
      transcript: 'Still low.',
    });
    await flush();
    expect(insertMessagesBatchMock).toHaveBeenCalledTimes(1);
    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      { sessionId: SESSION, messageId: 42, content: 'Still low.' },
      'realtime',
    );

    // Usage: xAI restarted its counter for the new socket (5 < 40), so the
    // previous leg's 40 is the offset and this leg's figure is assigned on
    // top of it; a later 12 on the same leg makes 52, never 40 + 5 + 12.
    fire(upstream2, { type: 'response.done', response: { id: 'r2' }, usage: { billable_audio_seconds: 5 } });
    await flush();
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 45, { finalized: false });
    fire(upstream2, { type: 'response.done', response: { id: 'r3' }, usage: { billable_audio_seconds: 12 } });
    await flush();
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 52, { finalized: false });
    expect(grokVoiceManager.getUsageSeconds(SESSION)).toBe(52);

    // The stale first socket's late events are ignored entirely.
    fire(upstream, { type: 'response.done', response: { id: 'r9' }, usage: { billable_audio_seconds: 999 } });
    await flush();
    expect(grokVoiceManager.getUsageSeconds(SESSION)).toBe(52);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(serverEndSessionMock).not.toHaveBeenCalled();
  });

  it('assigns the figure directly when xAI carries its cumulative counter across the resume', async () => {
    const { upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: { billable_audio_seconds: 40 } });
    await flush();
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    const upstream2 = upstreams[1];
    fire(upstream2, { type: 'session.updated', session: SESSION_CONFIG });
    fire(upstream2, { type: 'response.done', response: { id: 'r2' }, usage: { billable_audio_seconds: 47 } });
    await flush();
    expect(recordLiveUsageMock).toHaveBeenLastCalledWith(SESSION, 'grok-voice-3.0', 47, { finalized: false });
  });

  it('asks the model to pick up a reply the drop cut off', async () => {
    const { upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    fire(upstream, { type: 'response.created' });
    fire(upstream, { type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Let me say' });
    await flush();
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(insertMessagesBatchMock).toHaveBeenCalledWith([
      expect.objectContaining({ role: 'assistant', content: 'Let me say' }),
    ]);
    const upstream2 = upstreams[1];
    fire(upstream2, { type: 'session.updated', session: SESSION_CONFIG });
    await flush();
    const items = sent(upstream2).filter((m) => m.type === 'conversation.item.create');
    expect(items).toHaveLength(1);
    expect(items[0].item.role).toBe('system');
    expect(items[0].item.content[0].text).toMatch(/cut off/);
    expect(sent(upstream2).filter((m) => m.type === 'response.create')).toHaveLength(1);
  });

  it('retries the re-dial with backoff, and fails closed when the window elapses with no upstream', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 30_000 });
    fire(upstream, { type: 'response.done', response: { id: 'r1' }, usage: { billable_audio_seconds: 20 } });
    await flush();
    broadcastMock.mockClear();
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(upstreams).toHaveLength(2);
    // The re-dial attempt itself dies before opening.
    upstreams[1].emit('close', 1006, Buffer.from(''));
    await flush();
    expect(upstreams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(upstreams).toHaveLength(3);
    upstreams[2].emit('close', 1006, Buffer.from(''));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(upstreams).toHaveLength(4);
    expect(serverEndSessionMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(recordLiveUsageMock).toHaveBeenCalledWith(SESSION, 'grok-voice-3.0', 20, {
      finalized: true,
      closeReason: 'connection_lost',
    });
    expect(sent(client)).toContainEqual({ type: 'closed', reason: 'upstream_lost' });
    expect(serverEndSessionMock).toHaveBeenCalledWith(SESSION, expect.objectContaining({ reason: 'upstream_lost' }));
    expect(statusUpdates().map((s) => s.status)).toEqual(['upstream_reconnecting']);
    expect(grokVoiceManager.owns(SESSION)).toBe(false);
    // The attempt that was in flight when the window elapsed is closed, not kept.
    expect(upstreams[3].close).toHaveBeenCalledWith(1000, 'Session ended');
  });

  it('abandons a resume when the participant ends in the gap', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 60_000 });
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    expect(upstreams).toHaveLength(2);
    client.emit('message', Buffer.from(JSON.stringify({ type: 'end' })), false);
    await flush();
    expect(upstreams[1].close).toHaveBeenCalledWith(1000, expect.any(String));
    await grokVoiceManager.disconnect(SESSION);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(upstreams).toHaveLength(2);
  });

  it('a browser drop during an upstream resume does not shorten or replace the resume deadline, and both come back', async () => {
    const { client, upstream } = await bringUp({ reconnectWindowMs: 30_000 });
    broadcastMock.mockClear();
    upstream.emit('close', 1006, Buffer.from(''));
    await flush();
    client.emit('close');
    await flush();
    expect(statusUpdates().map((s) => s.status)).toEqual(['upstream_reconnecting', 'client_reconnecting']);

    const client2 = new FakeWs();
    await grokVoiceManager.attachClient(SESSION, client2 as unknown as import('ws').default);
    expect(sent(client2)).toEqual([
      { type: 'ready', model: 'grok-voice-3.0', resumed: true },
      { type: 'link', state: 'reconnecting' },
    ]);
    fire(upstreams[1], { type: 'session.updated', session: SESSION_CONFIG });
    await flush();
    expect(sent(client2)).toContainEqual({ type: 'link', state: 'restored' });
    expect(statusUpdates().map((s) => s.status)).toEqual([
      'upstream_reconnecting',
      'client_reconnecting',
      'connected',
      'connected',
    ]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(serverEndSessionMock).not.toHaveBeenCalled();
  });
});

describe('output content guard call sites (audit row 20)', () => {
  const WORKSHEET = { title: 'Evening plan', intro: 'A few steps for tonight', sections: [] };
  const callWorksheet = (upstream: InstanceType<typeof FakeWs>) =>
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'ws_1',
      name: 'create_custom_worksheet',
      arguments: JSON.stringify(WORKSHEET),
    });

  beforeEach(() => {
    guardMocks.screenVoiceAssistantTurn.mockReset();
    guardMocks.enforceToolArtefact.mockReset().mockResolvedValue({ held: false });
    guardMocks.shadowToolArtefact.mockReset();
  });
  afterEach(async () => {
    const { _setOutputGuardForTests, _setOutputGuardShadowForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(null);
    _setOutputGuardShadowForTests(null);
  });
  const shadowCallsOn = async (): Promise<void> => {
    const { _setOutputGuardShadowForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardShadowForTests(true);
  };

  it('both switches off: an assistant turn and an artefact tool call never reach the guard', async () => {
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'I hear you.' });
    callWorksheet(upstream);
    await flush();
    expect(guardMocks.screenVoiceAssistantTurn).not.toHaveBeenCalled();
    expect(guardMocks.shadowToolArtefact).not.toHaveBeenCalled();
    expect(guardMocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(executeToolMock).toHaveBeenCalledWith('create_custom_worksheet', WORKSHEET, expect.anything());
  });

  it('guard on: every finished assistant turn goes to the voice screen', async () => {
    const { _setOutputGuardForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(true);
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'I hear you.' });
    await flush();
    expect(guardMocks.screenVoiceAssistantTurn).toHaveBeenCalledWith(SESSION, 'I hear you.', 'grok');
  });

  it('shadow calls on: hands every finished assistant turn to the voice screen, after it has gone to the browser', async () => {
    await shadowCallsOn();
    const { client, upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'I hear you.' });
    await flush();
    expect(guardMocks.screenVoiceAssistantTurn).toHaveBeenCalledTimes(1);
    expect(guardMocks.screenVoiceAssistantTurn).toHaveBeenCalledWith(SESSION, 'I hear you.', 'grok');
    // The turn reached the browser and the transcript whatever the screen does.
    expect(sent(client)).toContainEqual({
      type: 'transcript',
      role: 'assistant',
      itemId: 'a1',
      text: 'I hear you.',
      final: true,
    });
  });

  it('a voice screen that throws does not cost the turn its row', async () => {
    await shadowCallsOn();
    guardMocks.screenVoiceAssistantTurn.mockImplementation(() => {
      throw new Error('guard broke');
    });
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'I hear you.' });
    await flush();
    const rows = insertMessagesBatchMock.mock.calls.flatMap((c: unknown[]) => c[0] as Array<{ role: string }>);
    expect(rows.filter((r) => r.role === 'assistant')).toHaveLength(1);
  });

  it('guard off, shadow calls on: an artefact tool runs exactly as before; the screen only records', async () => {
    await shadowCallsOn();
    const { client, upstream } = await bringUp();
    callWorksheet(upstream);
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith('create_custom_worksheet', WORKSHEET, expect.anything());
    expect(guardMocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(guardMocks.shadowToolArtefact).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', WORKSHEET);
    // The browser notice went out as it always did.
    expect(sent(client)).toContainEqual({
      type: 'tool_call',
      callId: 'ws_1',
      name: 'create_custom_worksheet',
      args: WORKSHEET,
    });
  });

  it('guard off, shadow calls on: a tool that is not an artefact never reaches the guard', async () => {
    await shadowCallsOn();
    const { upstream } = await bringUp();
    fire(upstream, { type: 'response.function_call_arguments.done', call_id: 'c', name: 'log_mood', arguments: '{}' });
    await flush();
    expect(executeToolMock).toHaveBeenCalled();
    expect(guardMocks.shadowToolArtefact).not.toHaveBeenCalled();
    expect(guardMocks.enforceToolArtefact).not.toHaveBeenCalled();
  });

  it('switch ON, held: the tool is NOT run, the overlay is hidden and the model is told nothing is on screen', async () => {
    const { _setOutputGuardForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(true);
    guardMocks.enforceToolArtefact.mockResolvedValue({ held: true });
    const { client, upstream } = await bringUp();
    callWorksheet(upstream);
    await flush();

    expect(guardMocks.enforceToolArtefact).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', WORKSHEET, 'voice');
    expect(executeToolMock).not.toHaveBeenCalled();
    // The held text never left the server: no tool_call notice, and nothing
    // sent to the browser carries the arguments.
    expect(sent(client).filter((m) => m.type === 'tool_call')).toEqual([]);
    expect(JSON.stringify(sent(client))).not.toContain('A few steps for tonight');
    expect(sent(client).find((m) => m.type === 'tool_outcome')).toMatchObject({
      callId: 'ws_1',
      name: 'create_custom_worksheet',
      overlay: 'hidden',
    });
    const out = sent(upstream).find((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(out!.item.output)).toMatchObject({
      success: false,
      error: "Nothing from this call is on the participant's screen. Do not say or suggest that it is.",
    });
  });

  it('switch ON, held: the arguments are in NO transcript row, NO staff event and NO analytics row', async () => {
    const { _setOutputGuardForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(true);
    const order: string[] = [];
    guardMocks.enforceToolArtefact.mockImplementation(async () => {
      order.push('screen');
      return { held: true };
    });
    insertMessagesBatchMock.mockImplementation(async (batch: Array<{ message_type?: string }>) => {
      if (batch[0]?.message_type === 'tool_call') order.push('tool_call row');
      return [{ message_id: 1 }];
    });
    const { upstream } = await bringUp();
    insertMessagesBatchMock.mockClear();
    broadcastMock.mockClear();
    callWorksheet(upstream);
    await flush();

    // Screened before the call was logged or announced to staff.
    expect(order).toEqual(['screen', 'tool_call row']);
    const written = JSON.stringify(insertMessagesBatchMock.mock.calls);
    expect(written).not.toContain('A few steps for tonight');
    expect(written).not.toContain('Evening plan');
    const callRow = insertMessagesBatchMock.mock.calls
      .flatMap((c: unknown[]) => c[0] as Array<{ message_type: string; metadata: Record<string, unknown> }>)
      .find((r) => r.message_type === 'tool_call');
    expect(callRow?.metadata).toEqual({
      tool_name: 'create_custom_worksheet',
      call_id: 'ws_1',
      arguments: { withheld_by: 'output_content_guard', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      channel: 'grok',
      status: 'held_by_output_guard',
    });
    const staff = broadcastMock.mock.calls
      .filter((c: unknown[]) => c[1] === 'sideband:tool-call')
      .map((c: unknown[]) => c[2]);
    expect(staff.length).toBeGreaterThan(0);
    for (const event of staff) {
      expect(event).not.toHaveProperty('args');
      expect(event).toMatchObject({ argsWithheld: true, status: 'held_by_output_guard' });
    }
    expect(JSON.stringify(broadcastMock.mock.calls)).not.toContain('A few steps for tonight');
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', null, true);
  });

  it('switch ON, clean: the tool runs and the browser is told once, before the outcome', async () => {
    const { _setOutputGuardForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(true);
    const { client, upstream } = await bringUp();
    callWorksheet(upstream);
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith('create_custom_worksheet', WORKSHEET, expect.anything());
    const kinds = sent(client)
      .filter((m) => m.type === 'tool_call' || m.type === 'tool_outcome')
      .map((m) => m.type);
    expect(kinds).toEqual(['tool_call', 'tool_outcome']);
  });

  it('switch ON, the gate itself breaks: a worksheet is held (fail closed), a safety plan still runs', async () => {
    const { _setOutputGuardForTests } = await import('../utils/outputGuardSwitch.js');
    _setOutputGuardForTests(true);
    guardMocks.enforceToolArtefact.mockRejectedValue(new Error('guard broke'));
    const { upstream } = await bringUp();
    callWorksheet(upstream);
    await flush();
    expect(executeToolMock).not.toHaveBeenCalled();
    fire(upstream, {
      type: 'response.function_call_arguments.done',
      call_id: 'sp_1',
      name: 'create_safety_plan',
      arguments: JSON.stringify({ warning_signs: ['x'], coping_strategies: ['y'] }),
    });
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith('create_safety_plan', expect.anything(), expect.anything());
  });
});
