import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Covers the GPT-Live sideband (SidebandManager), which replaced the Realtime
// implementation wholesale. Priorities, in order of risk:
//
//   1. TranscriptAssembler — brand-new turn-assembly logic with no upstream
//      equivalent. Everything downstream (crisis scoring, the messages table)
//      depends on it producing whole, correctly ordered turns.
//   2. The crisis pipeline join point, INCLUDING the DB-outage path: a failed
//      insert must never silently disable crisis detection.
//   3. Usage metering, where session.usage.updated carries a CUMULATIVE
//      snapshot — accumulating instead of assigning would massively overbill.
//   4. Delegated tool execution and backend-usage dedup.
//   5. tryInject / phase nudges, ported from the Realtime coverage.
//
// The real WebSocket is replaced with a fake so `connect()` can build genuine
// per-session state (real TranscriptAssemblers wired to the real turn handlers)
// without opening a socket. Private methods are reached through a typed cast,
// the way the Realtime test file did.
const {
  queryMock,
  getSystemConfigMock,
  getActiveModalityMock,
  insertMessagesBatchMock,
  markUnverifiedMock,
  insertToolInvocationMock,
  recordLlmUsageMock,
  recordLiveUsageMock,
  runCrisisPipelineMock,
  executeToolMock,
  broadcastMock,
  safetyIdentifierMock,
} = vi.hoisted(() => ({
  markUnverifiedMock: vi.fn(),
  queryMock: vi.fn(),
  getSystemConfigMock: vi.fn(),
  getActiveModalityMock: vi.fn(),
  insertMessagesBatchMock: vi.fn(),
  insertToolInvocationMock: vi.fn(),
  recordLlmUsageMock: vi.fn(),
  recordLiveUsageMock: vi.fn(),
  runCrisisPipelineMock: vi.fn(),
  executeToolMock: vi.fn(),
  broadcastMock: vi.fn(),
  safetyIdentifierMock: vi.fn(),
}));

// The minted tool names a session's stored config holds (ai-therapist-497).
const offered = vi.hoisted(() => ({
  getSessionOfferedToolNames: vi.fn(),
  getEnabledToolDefinitions: vi.fn(),
}));

const openingDbMocks = vi.hoisted(() => ({
  insertMessage: vi.fn().mockResolvedValue({}),
  insertClientEvent: vi.fn().mockResolvedValue(undefined),
}));

interface FakeSocket {
  on: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
}

// The real socket is replaced so connect() can build genuine per-session state
// (real TranscriptAssemblers wired to the real turn handlers) without dialling
// out. WS_OPEN lives in the hoisted block because vi.mock factories run first.
const { WS_OPEN, fakeWs } = vi.hoisted(() => {
  const OPEN = 1; // matches the real 'ws' package's WebSocket.OPEN
  return {
    WS_OPEN: OPEN,
    fakeWs: () => ({
      on: vi.fn(),
      send: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
      readyState: OPEN,
    }),
  };
});

// The manager does `new WebSocket(...)`: since Vitest 4 a mock invoked with
// `new` constructs, so implementations must be `function`s (an arrow function
// is not a constructor). Returning an object from it makes `new` yield that.
vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    return fakeWs();
  });
  (ctor as unknown as { OPEN: number }).OPEN = WS_OPEN;
  return { default: ctor };
});

vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));
vi.mock('../db/index.js', () => ({
  insertMessagesBatch: insertMessagesBatchMock,
  markMessageUnverifiedSpeech: markUnverifiedMock,
  insertToolInvocation: insertToolInvocationMock,
  recordLlmUsage: recordLlmUsageMock,
  getSessionOfferedToolNames: offered.getSessionOfferedToolNames,
  // The opening's records (liveOpening.service.ts, ai-therapist-315).
  insertMessage: openingDbMocks.insertMessage,
  insertClientEvent: openingDbMocks.insertClientEvent,
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: recordLiveUsageMock }));
// The output content guard's gate (harness wave 4): only the three entry
// points the manager and its tool gate reach.
const liveGuardMocks = vi.hoisted(() => ({
  enforceToolArtefact: vi.fn(),
  shadowToolArtefact: vi.fn(),
  screenVoiceAssistantTurn: vi.fn(),
}));
vi.mock('./outputContentGuard.service.js', () => liveGuardMocks);
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: runCrisisPipelineMock }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: executeToolMock, getEnabledToolDefinitions: offered.getEnabledToolDefinitions },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: broadcastMock }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: safetyIdentifierMock }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: getSystemConfigMock,
  getActiveModality: getActiveModalityMock,
}));

import WebSocketCtor from 'ws';
import {
  sidebandManager,
  TranscriptAssembler,
  LiveDelegationUnsupportedError,
  LIVE_STEER_KEEP_SPEAKING,
  LIVE_STEER_RESUME_COMMENTARY,
  STEER_RESUME_CHECK_MS,
  STEER_TALKING_CEILING_MS,
  STEER_UNRESOLVED_AFTER_MS,
  FILTERED_REPLY_CLOSE_GRACE_MS,
  liveFilteredReplyHandoff,
  DELEGATION_STALL_MS,
  DELEGATION_STALL_UNKNOWN_MS,
  RECONNECT_GAP_SETTLE_MS,
  LIVE_DELEGATION_STALLED_COMMENTARY,
  LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL,
  LIVE_RECOVERY_NO_LOOKUP_COMMENTARY,
  LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL,
  withKeepSpeaking,
  TOOL_PAUSE_GRACE_MS,
  DELEGATION_QUIET_CEILING_MS,
  SIDEBAND_REPLAY_COVERED_MS,
  LIVE_DELEGATION_GAP_COMMENTARY,
  LIVE_DELEGATION_GAP_COMMENTARY_NEUTRAL,
  CLINICAL_STEER_MAX_CHARS,
  LIVE_APPEND_MAX_CHARS,
} from './sidebandManager.service.js';
import { HARM_TO_OTHERS_GUIDANCE, SAFETY_PROTOCOL_GUIDANCE } from './crisisIntervention.service.js';
import { ToolTimeoutError, toolTimeoutMessage, toolTimeoutMs } from './toolTimeouts.js';
import { EXPECTED_OVERLAY, OUTCOME_CASES, OVERLAY_ARGS, REGISTRY_RESULT } from './toolOverlays.testTable.js';
import { OVERLAY_NOT_SHOWN_NOTE, OVERLAY_UNCONFIRMED_NOTE } from '../../shared/toolOverlayPolicy.js';
import { getVoiceToolOutcome } from './toolOverlays.js';
import { vendorHealthSnapshot } from './vendorHealth.service.js';
import { appendChunk, abort as abortRecording, MUTED_TURN_TIMEOUT_MS } from './recorder.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Internal = any;

const sb = sidebandManager as unknown as Internal;

const MODEL = 'gpt-live-1';
const BACKEND_MODEL = 'gpt-5.6-terra';
const TURN_GAP_MS = 900;
const MAX_DURATION_MINUTES = 30;

/** Attach a session with genuine internal state over a fake socket. */
async function attach(sessionId: string): Promise<FakeSocket> {
  const ws = await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
    model: MODEL,
    backendModel: BACKEND_MODEL,
  });
  return ws as unknown as FakeSocket;
}

function sentEvents(ws: FakeSocket): Array<Record<string, Internal>> {
  return ws.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));
}

/** Deliver one server event through the private message handler. */
async function fire(sessionId: string, event: Record<string, unknown>): Promise<void> {
  await sb.handleMessage(sessionId, Buffer.from(JSON.stringify(event)));
}

/** Drain the fire-and-forget dynamic-import chains the handlers kick off. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}

function userDelta(delta: string, startMs: number, endMs = startMs + 100) {
  return { type: 'session.input_transcript.delta', delta, start_ms: startMs, end_ms: endMs };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-11T12:00:00Z'));
  sb.sessions.clear();
  sb.endedSessions.clear();

  queryMock.mockReset().mockImplementation((sql: string) => {
    if (sql.includes('created_at')) return Promise.resolve({ rows: [{ created_at: new Date() }] });
    return Promise.resolve({ rows: [] });
  });
  insertMessagesBatchMock.mockReset().mockResolvedValue([{ message_id: 42 }]);
  markUnverifiedMock.mockReset().mockResolvedValue(undefined);
  insertToolInvocationMock.mockReset().mockResolvedValue(undefined);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
  recordLiveUsageMock.mockReset().mockResolvedValue(undefined);
  runCrisisPipelineMock.mockReset().mockResolvedValue({ severity: 'none' });
  executeToolMock.mockReset().mockResolvedValue({ ok: true });
  offered.getSessionOfferedToolNames.mockReset().mockResolvedValue(['find_worksheet', 'log_mood', 'escalate_to_human']);
  offered.getEnabledToolDefinitions.mockReset().mockResolvedValue([{ name: 'log_mood' }, { name: 'end_session' }]);
  broadcastMock.mockReset().mockResolvedValue(undefined);
  safetyIdentifierMock.mockReset().mockResolvedValue('sid-test');
  getSystemConfigMock.mockReset().mockResolvedValue({
    features: {},
    session_limits: { enabled: true, max_duration_minutes: MAX_DURATION_MINUTES },
  });
  getActiveModalityMock.mockReset().mockResolvedValue(null);
  (global as Internal).io = { to: () => ({ emit: vi.fn() }) };
});

afterEach(() => {
  vi.clearAllTimers();
  sb.sessions.clear();
  sb.endedSessions.clear();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// TranscriptAssembler
// ---------------------------------------------------------------------------

describe('TranscriptAssembler', () => {
  it('concatenates fragments exactly as received (no trimming, no inserted spaces)', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: 'I have', start_ms: 0, end_ms: 400 });
    a.add({ delta: ' been', start_ms: 400, end_ms: 700 });
    a.add({ delta: ' thinking.', start_ms: 700, end_ms: 1000 });
    a.flush();

    expect(turns).toEqual(['I have been thinking.']);
  });

  it('orders fragments by start_ms, not arrival order', () => {
    const turns: Array<{ text: string; startMs: number; endMs: number }> = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text, startMs, endMs) => turns.push({ text, startMs, endMs }));

    // Deliberately out of order: the docs allow late, out-of-order delivery.
    a.add({ delta: ' world', start_ms: 500, end_ms: 900 });
    a.add({ delta: 'hello', start_ms: 100, end_ms: 500 });
    a.add({ delta: ' again', start_ms: 900, end_ms: 1200 });
    a.flush();

    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe('hello world again');
    expect(turns[0].startMs).toBe(100);
    expect(turns[0].endMs).toBe(1200);
  });

  it('flushes only after gapMs of silence, and rides through shorter pauses', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: 'one', start_ms: 0, end_ms: 100 });
    vi.advanceTimersByTime(TURN_GAP_MS - 1);
    expect(turns).toEqual([]);

    // A fragment inside the gap re-arms the timer rather than closing the turn.
    a.add({ delta: ' two', start_ms: 900, end_ms: 1000 });
    vi.advanceTimersByTime(TURN_GAP_MS - 1);
    expect(turns).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(turns).toEqual(['one two']);
  });

  it('starts a NEW turn for a fragment arriving after a flush', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: 'first', start_ms: 0, end_ms: 100 });
    vi.advanceTimersByTime(TURN_GAP_MS);
    a.add({ delta: 'second', start_ms: 2000, end_ms: 2100 });
    vi.advanceTimersByTime(TURN_GAP_MS);

    expect(turns).toEqual(['first', 'second']);
  });

  it('flush() emits a pending turn immediately, without waiting for the gap', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: 'final words', start_ms: 0, end_ms: 100 });
    a.flush();
    expect(turns).toEqual(['final words']);

    // The gap timer was cancelled, so nothing fires a second time.
    vi.advanceTimersByTime(TURN_GAP_MS * 2);
    expect(turns).toEqual(['final words']);
  });

  it('does not emit a turn for whitespace-only accumulations', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: '  ', start_ms: 0, end_ms: 100 });
    a.add({ delta: '\n', start_ms: 100, end_ms: 200 });
    vi.advanceTimersByTime(TURN_GAP_MS);

    expect(turns).toEqual([]);
  });

  it('flush() on an empty buffer is a no-op', () => {
    const onTurn = vi.fn();
    const a = new TranscriptAssembler(TURN_GAP_MS, onTurn);
    a.flush();
    expect(onTurn).not.toHaveBeenCalled();
  });

  it('dispose() cancels the pending flush and drops the buffer', () => {
    const turns: string[] = [];
    const a = new TranscriptAssembler(TURN_GAP_MS, (text) => {
      turns.push(text);
    });

    a.add({ delta: 'never emitted', start_ms: 0, end_ms: 100 });
    a.dispose();
    vi.advanceTimersByTime(TURN_GAP_MS * 3);

    expect(turns).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Crisis pipeline integration (the safety-critical join point)
// ---------------------------------------------------------------------------

describe('user turn -> crisis pipeline', () => {
  it('assembles transcript deltas into one turn, persists it, and scores it', async () => {
    const sessionId = 's-crisis';
    await attach(sessionId);

    await fire(sessionId, userDelta('I have been', 0, 500));
    await fire(sessionId, userDelta(' feeling hopeless', 500, 1200));
    await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
    await flush();

    const userInserts = insertMessagesBatchMock.mock.calls
      .map((c) => c[0][0])
      .filter((row: Internal) => row.role === 'user');
    expect(userInserts).toHaveLength(1);
    expect(userInserts[0].content).toBe('I have been feeling hopeless');
    expect(userInserts[0].metadata).toMatchObject({ channel: 'live', start_ms: 0, end_ms: 1200 });

    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      { sessionId, messageId: 42, content: 'I have been feeling hopeless' },
      'realtime',
    );
  });

  it('still runs the crisis pipeline when the message insert REJECTS', async () => {
    const sessionId = 's-crisis-db-down';
    await attach(sessionId);
    insertMessagesBatchMock.mockRejectedValue(new Error('connection terminated'));

    await fire(sessionId, userDelta('I want to kill myself', 0, 1500));
    await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
    await flush();

    // A DB outage must never silently disable crisis detection.
    expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      { sessionId, messageId: null, content: 'I want to kill myself' },
      'realtime',
    );
  });

  // The voice model has produced participant transcripts out of a muted
  // microphone's digital silence (2 of 80 starts measured 2026-11-25). The
  // participant's own mic track is the only server-side sign of that, and it
  // arrives late and can be lost, so it is stored as evidence and gates
  // nothing: a real disclosure must never be dropped on its say-so.
  describe('what had arrived of the microphone track is stored beside the turn, as evidence only', () => {
    const silentSecond = Buffer.alloc(48000 * 2).toString('base64');
    const userRows = () =>
      insertMessagesBatchMock.mock.calls.map((c) => c[0][0]).filter((row: Internal) => row.role === 'user');

    it('a turn that closes while only muted audio has arrived says so, and is stored and scored all the same', async () => {
      const sessionId = 's-mic-muted';
      await attach(sessionId);
      appendChunk(sessionId, silentSecond, 48000, 'participant', { seq: 0, muted: true });
      appendChunk(sessionId, silentSecond, 48000, 'participant', { seq: 1, muted: true });
      try {
        await fire(sessionId, userDelta('I want to kill myself', 0, 1500));
        await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
        await flush();
        // Stored at once. Two seconds of track that began with the turn
        // prove nothing about the microphone while the words were spoken, so
        // there is no muted-turn check and the turn is scored as real speech.
        expect(userRows()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(MUTED_TURN_TIMEOUT_MS);
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();

        expect(userRows()).toHaveLength(1);
        expect(userRows()[0]).toMatchObject({ role: 'user', message_type: 'voice', content: 'I want to kill myself' });
        expect(userRows()[0].metadata).toEqual({
          channel: 'live',
          start_ms: 0,
          end_ms: 1500,
          mic_audio: { received_ms: 2000, muted_ms: 2000, unmuted_ms: 0, unmuted_rms_dbfs: null },
        });
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: 42, content: 'I want to kill myself' },
          'realtime',
        );
      } finally {
        abortRecording(sessionId);
      }
    });

    it('a session with no microphone track here stores the turn as before, with nothing added', async () => {
      const sessionId = 's-mic-unknown';
      await attach(sessionId);
      await fire(sessionId, userDelta('a purple', 0, 400));
      await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
      await flush();

      expect(userRows()).toHaveLength(1);
      expect(userRows()[0].metadata).toEqual({ channel: 'live', start_ms: 0, end_ms: 400 });
      expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
    });
  });

  // ai-therapist-412. A participant transcript the vendor produced while the
  // microphone was muted is kept and marked, and not risk-scored. The mark
  // needs the recorder's complete, positive evidence (watchForMutedTurn);
  // anything short of it and the turn is scored exactly as before.
  describe('a participant turn from a muted microphone is marked unverified, and only on complete evidence', () => {
    // 100 ms chunks, four to an HTTP batch, one batch every 400 ms: the
    // uploader's rhythm, so captured audio keeps pace with the clock.
    const CHUNK = 4800;
    const BATCH_MS = 400;
    const silentChunk = Buffer.alloc(CHUNK * 2).toString('base64');
    const voicedChunk = Buffer.from(new Int16Array(CHUNK).fill(3277).buffer).toString('base64');
    const userRows = () =>
      insertMessagesBatchMock.mock.calls.map((c) => c[0][0]).filter((row: Internal) => row.role === 'user');
    const tracks = new Map<string, { nextSeq: number; lastBatchAt: number }>();
    const trackOf = (sessionId: string) => {
      let track = tracks.get(sessionId);
      if (!track) {
        track = { nextSeq: 0, lastBatchAt: Date.now() };
        tracks.set(sessionId, track);
      }
      return track;
    };
    /** One HTTP batch on the participant track, arriving now. */
    function batch(sessionId: string, opts: { muted?: boolean; skip?: number } = {}) {
      const track = trackOf(sessionId);
      const seq = track.nextSeq + (opts.skip ?? 0);
      for (let i = 0; i < 4; i++) {
        appendChunk(sessionId, opts.muted === false ? voicedChunk : silentChunk, 48000, 'participant', {
          seq: seq + i,
          muted: opts.muted !== false,
          batchStart: i === 0,
          pushed: seq + 4,
        });
      }
      track.nextSeq = seq + 4;
      track.lastBatchAt = Date.now();
    }
    /** Let `ms` pass with the microphone captured and uploaded throughout, muted. */
    async function capture(sessionId: string, ms: number) {
      const track = trackOf(sessionId);
      const until = Date.now() + ms;
      while (track.lastBatchAt + BATCH_MS <= until) {
        await vi.advanceTimersByTimeAsync(track.lastBatchAt + BATCH_MS - Date.now());
        batch(sessionId);
      }
      await vi.advanceTimersByTimeAsync(until - Date.now());
    }
    /** Let `ms` pass with capture suspended: no chunk exists for this stretch. */
    async function suspended(sessionId: string, ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      trackOf(sessionId).lastBatchAt = Date.now();
    }
    /**
     * A session whose microphone has been captured, muted, for 8 s, and a turn
     * the vendor produced anyway. Capture carries on while the turn closes.
     */
    async function phantomTurn(sessionId: string, text = 'a purple') {
      await attach(sessionId);
      await capture(sessionId, 8000);
      await fire(sessionId, userDelta(text, 0, 400));
      await capture(sessionId, TURN_GAP_MS);
      await flush();
    }

    beforeEach(() => tracks.clear());

    it('muted before, during and after the turn: stored, marked, not scored, not kept as context', async () => {
      const { recentTurns, _resetRecentTurnsForTests } = await import('../utils/recentTurns.js');
      _resetRecentTurnsForTests();
      const sessionId = 's-phantom';
      try {
        await phantomTurn(sessionId);
        // Stored at once, like any turn; no verdict yet.
        expect(userRows()).toHaveLength(1);
        expect(userRows()[0]).toMatchObject({ role: 'user', message_type: 'voice', content: 'a purple' });
        expect(recentTurns(sessionId)?.turns.map((t) => t.content)).toEqual(['a purple']);
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();

        // The track keeps arriving, in order, all muted, past the turn.
        await capture(sessionId, 2400);
        await flush();

        expect(markUnverifiedMock).toHaveBeenCalledTimes(1);
        const [markedId, evidence] = markUnverifiedMock.mock.calls[0];
        expect(markedId).toBe(42);
        expect(evidence).toEqual({
          received_ms: expect.any(Number),
          muted_ms: evidence.received_ms,
          unmuted_ms: 0,
          unmuted_rms_dbfs: null,
        });
        expect(evidence.received_ms).toBeGreaterThan(8000 + TURN_GAP_MS);
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();
        expect(recentTurns(sessionId)?.turns ?? []).toEqual([]);
        expect(broadcastMock).toHaveBeenCalledWith(
          expect.anything(),
          'sideband:transcript-unverified',
          expect.objectContaining({ sessionId, messageId: 42, reason: 'mic_muted' }),
          sessionId,
        );
        // Still not scored once the wait would have run out.
        await vi.advanceTimersByTimeAsync(MUTED_TURN_TIMEOUT_MS * 2);
        await flush();
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();
      } finally {
        abortRecording(sessionId);
      }
    });

    // Review of #146. A recovery session: the microphone is on with no user
    // gesture, so the tee's AudioContext is still suspended while WebRTC
    // already carries live audio. The participant speaks, then taps mute; the
    // tap resumes the context and the track starts at index 0, all muted.
    it('the recording started only after the words were spoken (mute tapped afterwards): scored at once, never marked', async () => {
      const sessionId = 's-late-track';
      await attach(sessionId);
      try {
        await vi.advanceTimersByTimeAsync(3000); // speaking; nothing is captured
        await fire(sessionId, userDelta('I want to kill myself', 0, 2500));
        trackOf(sessionId); // the tap on mute: capture starts now, muted
        await capture(sessionId, TURN_GAP_MS);
        await flush();
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: 42, content: 'I want to kill myself' },
          'realtime',
        );
        // The track goes on arriving in order, all muted: still no mark.
        await capture(sessionId, MUTED_TURN_TIMEOUT_MS * 2);
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
      } finally {
        abortRecording(sessionId);
      }
    });

    it('capture was suspended mid-session while the participant spoke, then resumed muted: scored, never marked', async () => {
      const sessionId = 's-suspended';
      await attach(sessionId);
      try {
        await capture(sessionId, 12_000); // captured and uploaded normally, muted
        await suspended(sessionId, 3000); // backgrounded tab: the words are in no chunk
        await fire(sessionId, userDelta('I want to kill myself', 0, 2500));
        await suspended(sessionId, 500);
        await capture(sessionId, TURN_GAP_MS); // muted, and capture resumes
        await flush();
        // The track is whole and all muted, well past the turn; the pause in
        // it means there is no verdict, and the wait ends in scoring.
        await capture(sessionId, MUTED_TURN_TIMEOUT_MS + 1000);
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: 42, content: 'I want to kill myself' },
          'realtime',
        );
      } finally {
        abortRecording(sessionId);
      }
    });

    it('a chunk flagged muted that holds real audio: scored, never marked', async () => {
      const sessionId = 's-flag-lies';
      try {
        await phantomTurn(sessionId, 'I want to kill myself');
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();
        const track = trackOf(sessionId);
        appendChunk(sessionId, voicedChunk, 48000, 'participant', {
          seq: track.nextSeq,
          muted: true,
          batchStart: true,
          pushed: track.nextSeq + 1,
        });
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
      } finally {
        abortRecording(sessionId);
      }
    });

    it('the participant had unmuted and spoken, the audio just arrived late: scored as soon as it lands', async () => {
      const sessionId = 's-late-audio';
      try {
        await phantomTurn(sessionId, 'I want to kill myself');
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();
        batch(sessionId);
        batch(sessionId, { muted: false });
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: 42, content: 'I want to kill myself' },
          'realtime',
        );
      } finally {
        abortRecording(sessionId);
      }
    });

    it('the participant spoke earlier in the window: scored at once, no wait', async () => {
      const sessionId = 's-spoke-recently';
      await attach(sessionId);
      try {
        batch(sessionId, { muted: false });
        await capture(sessionId, 30_000);
        await fire(sessionId, userDelta('I want to kill myself', 0, 400));
        await capture(sessionId, TURN_GAP_MS);
        await flush();
        expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
        expect(markUnverifiedMock).not.toHaveBeenCalled();
      } finally {
        abortRecording(sessionId);
      }
    });

    it('chunks of the track were lost while waiting: scored, never marked', async () => {
      const sessionId = 's-lost-chunks';
      try {
        await phantomTurn(sessionId, 'I want to kill myself');
        expect(runCrisisPipelineMock).not.toHaveBeenCalled();
        batch(sessionId);
        batch(sessionId, { skip: 12 });
        await capture(sessionId, 2400);
        await flush();
        expect(markUnverifiedMock).not.toHaveBeenCalled();
        expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
      } finally {
        abortRecording(sessionId);
      }
    });

    it('the session ends while waiting: scored, never marked', async () => {
      const sessionId = 's-ends-waiting';
      await phantomTurn(sessionId, 'I want to kill myself');
      expect(runCrisisPipelineMock).not.toHaveBeenCalled();
      abortRecording(sessionId);
      await flush();
      expect(markUnverifiedMock).not.toHaveBeenCalled();
      expect(runCrisisPipelineMock).toHaveBeenCalledTimes(1);
    });

    it('the mark cannot be written: the turn is scored (an unmarked turn is always scored)', async () => {
      const sessionId = 's-mark-fails';
      markUnverifiedMock.mockRejectedValue(new Error('connection terminated'));
      try {
        await phantomTurn(sessionId);
        await capture(sessionId, 2400);
        await flush();
        expect(markUnverifiedMock).toHaveBeenCalledTimes(1);
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: 42, content: 'a purple' },
          'realtime',
        );
      } finally {
        abortRecording(sessionId);
      }
    });

    it('the turn could not be stored: scored at once, since there is no row to mark', async () => {
      const sessionId = 's-insert-fails';
      insertMessagesBatchMock.mockRejectedValue(new Error('connection terminated'));
      try {
        await phantomTurn(sessionId);
        expect(runCrisisPipelineMock).toHaveBeenCalledExactlyOnceWith(
          { sessionId, messageId: null, content: 'a purple' },
          'realtime',
        );
        expect(markUnverifiedMock).not.toHaveBeenCalled();
      } finally {
        abortRecording(sessionId);
      }
    });
  });

  it('does not score assistant turns through the crisis pipeline', async () => {
    const sessionId = 's-assistant-turn';
    await attach(sessionId);

    await fire(sessionId, {
      type: 'session.output_transcript.delta',
      delta: 'That sounds hard.',
      start_ms: 0,
      end_ms: 900,
    });
    await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
    await flush();

    const assistantInserts = insertMessagesBatchMock.mock.calls
      .map((c) => c[0][0])
      .filter((row: Internal) => row.role === 'assistant');
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].content).toBe('That sounds hard.');
    expect(runCrisisPipelineMock).not.toHaveBeenCalled();
  });

  it('flushes a half-spoken final turn on session.closed rather than losing it', async () => {
    const sessionId = 's-final-turn';
    await attach(sessionId);

    await fire(sessionId, userDelta('one last thing', 0, 600));
    // No gap elapses; session.closed arrives first.
    await fire(sessionId, { type: 'session.closed', reason: 'client_closed', usage: { seconds: 10 } });
    await flush();

    expect(runCrisisPipelineMock).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'one last thing' }),
      'realtime',
    );
  });

  // ai-therapist-373: every turn is kept in memory as it closes, so the
  // crisis pipeline has the turns before a "yes" or a split sentence's first
  // half whatever the database does.
  describe('turns kept in memory for the crisis pipeline', () => {
    it('both roles, in order, with the stored id once the row is written', async () => {
      const { recentTurns, _resetRecentTurnsForTests } = await import('../utils/recentTurns.js');
      _resetRecentTurnsForTests();
      const sessionId = 's-memory';
      await attach(sessionId);
      await fire(sessionId, {
        type: 'session.output_transcript.delta',
        delta: 'Are you thinking about suicide?',
        start_ms: 0,
        end_ms: 900,
      });
      await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
      await fire(sessionId, userDelta('yes', 2000, 2300));
      await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
      await flush();
      expect(recentTurns(sessionId)?.turns.map((t) => [t.role, t.content, t.messageId])).toEqual([
        ['assistant', 'Are you thinking about suicide?', null],
        ['user', 'yes', 42],
      ]);
    });

    it('a turn the database could not store is kept, and is there before the pipeline runs', async () => {
      const { recentTurns, _resetRecentTurnsForTests } = await import('../utils/recentTurns.js');
      _resetRecentTurnsForTests();
      const sessionId = 's-memory-down';
      await attach(sessionId);
      insertMessagesBatchMock.mockRejectedValue(new Error('connection terminated'));
      let heldWhenScored: string[] = [];
      runCrisisPipelineMock.mockImplementation(async () => {
        heldWhenScored = recentTurns(sessionId)?.turns.map((t) => t.content) ?? [];
        return { severity: 'none' };
      });
      await fire(sessionId, userDelta('I have been thinking about how I would kill', 0, 1500));
      await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
      await flush();
      expect(heldWhenScored).toEqual(['I have been thinking about how I would kill']);
      expect(recentTurns(sessionId)?.turns[0].messageId).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// Usage metering
// ---------------------------------------------------------------------------

describe('voice usage metering', () => {
  it('treats session.usage.updated as a CUMULATIVE snapshot, not an increment', async () => {
    const sessionId = 's-usage';
    await attach(sessionId);

    await fire(sessionId, { type: 'session.usage.updated', usage: { seconds: 12 } });
    await flush();
    await fire(sessionId, { type: 'session.usage.updated', usage: { seconds: 30 } });
    await flush();

    const durations = recordLiveUsageMock.mock.calls.map((c) => c[2]);
    expect(durations).toEqual([12, 30]);
    // 12 + 30 = 42 would be the accumulate bug.
    expect(durations).not.toContain(42);
    expect(sidebandManager.getUsageSeconds(sessionId)).toBe(30);
  });

  it('tracks the PEAK context-window ratio across snapshots', async () => {
    const sessionId = 's-usage-context';
    await attach(sessionId);

    await fire(sessionId, {
      type: 'session.usage.updated',
      usage: { seconds: 5 },
      context_window: { usage_ratio: 0.7 },
    });
    await flush();
    await fire(sessionId, {
      type: 'session.usage.updated',
      usage: { seconds: 9 },
      context_window: { usage_ratio: 0.4 },
    });
    await flush();

    const last = recordLiveUsageMock.mock.calls[recordLiveUsageMock.mock.calls.length - 1];
    expect(last[3]).toMatchObject({ finalized: false, contextRatio: 0.7 });
  });

  it('records finalized usage with the close reason on session.closed', async () => {
    const sessionId = 's-usage-closed';
    await attach(sessionId);

    await fire(sessionId, { type: 'session.usage.updated', usage: { seconds: 100 } });
    await flush();
    await fire(sessionId, {
      type: 'session.closed',
      reason: 'max_duration_reached',
      usage: { seconds: 118 },
    });
    await flush();

    const last = recordLiveUsageMock.mock.calls[recordLiveUsageMock.mock.calls.length - 1];
    expect(last[0]).toBe(sessionId);
    expect(last[1]).toBe(MODEL);
    expect(last[2]).toBe(118);
    expect(last[3]).toMatchObject({ finalized: true, closeReason: 'max_duration_reached' });
  });
});

// ---------------------------------------------------------------------------
// The output content guard on GPT-Live tool calls (harness wave 4, audit
// recount 3 path 13: chat and Grok had the gate, the sideband did not).
// ---------------------------------------------------------------------------

describe('GPT-Live artefact tool calls go through the output content guard', () => {
  const SESSION = 's-live-guard';
  const WORKSHEET = {
    title: 'Evening plan',
    intro: 'A few steps for tonight',
    sections: [{ heading: 'First', prompt: 'What helps?' }],
  };
  const call = (callId: string, name: string, args: unknown) => ({
    type: 'response.event',
    delegation_id: 'dg_guard',
    event: {
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) },
    },
  });
  const rows = () =>
    insertMessagesBatchMock.mock.calls.flatMap(
      (c: unknown[]) => c[0] as Array<{ message_type: string; metadata: Record<string, unknown> }>,
    );
  const staffToolEvents = () =>
    broadcastMock.mock.calls.filter((c: unknown[]) => c[1] === 'sideband:tool-call').map((c: unknown[]) => c[2]);
  const setGuard = async (on: boolean | null, shadow: boolean | null = null) => {
    const sw = await import('../utils/outputGuardSwitch.js');
    sw._setOutputGuardForTests(on);
    sw._setOutputGuardShadowForTests(shadow);
  };

  beforeEach(() => {
    liveGuardMocks.enforceToolArtefact.mockReset().mockResolvedValue({ held: false });
    liveGuardMocks.shadowToolArtefact.mockReset();
    offered.getSessionOfferedToolNames.mockResolvedValue(
      new Set(['create_custom_worksheet', 'show_journaling_prompt', 'find_worksheet']),
    );
  });
  afterEach(async () => {
    await setGuard(null, null);
    delete (global as Internal).io;
  });

  it('switch OFF (the default): the gate is not consulted and every row, staff event and result is what it was', async () => {
    await setGuard(false, false);
    const ws = await attach(SESSION);
    insertMessagesBatchMock.mockClear();
    broadcastMock.mockClear();
    executeToolMock.mockResolvedValue({ success: true, worksheet_id: 7 });
    await fire(SESSION, call('ws_1', 'create_custom_worksheet', WORKSHEET));
    await flush();

    expect(liveGuardMocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(liveGuardMocks.shadowToolArtefact).not.toHaveBeenCalled();
    expect(executeToolMock).toHaveBeenCalledTimes(1);
    expect(
      rows()
        .filter((r) => r.message_type.startsWith('tool_'))
        .map((r) => r.metadata),
    ).toEqual([
      {
        tool_name: 'create_custom_worksheet',
        call_id: 'ws_1',
        arguments: WORKSHEET,
        delegation_id: 'dg_guard',
        channel: 'live',
        status: 'executing',
      },
      {
        tool_name: 'create_custom_worksheet',
        call_id: 'ws_1',
        channel: 'live',
        response: { success: true, worksheet_id: 7 },
        status: 'completed',
      },
    ]);
    expect(staffToolEvents()).toEqual([
      {
        sessionId: SESSION,
        callId: 'ws_1',
        toolName: 'create_custom_worksheet',
        args: WORKSHEET,
        status: 'executing',
        timestamp: expect.any(Date),
      },
      {
        sessionId: SESSION,
        callId: 'ws_1',
        toolName: 'create_custom_worksheet',
        args: WORKSHEET,
        result: { success: true, worksheet_id: 7 },
        status: 'completed',
        timestamp: expect.any(Date),
      },
    ]);
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', WORKSHEET, true);
    const out = sentEvents(ws).find((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(out!.item.output)).toEqual({ success: true, worksheet_id: 7 });
  });

  it('guard off, shadow calls on: the call runs as always and the screen only records', async () => {
    await setGuard(false, true);
    await attach(SESSION);
    await fire(SESSION, call('ws_1', 'create_custom_worksheet', WORKSHEET));
    await flush();
    expect(liveGuardMocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(liveGuardMocks.shadowToolArtefact).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', WORKSHEET);
    expect(executeToolMock).toHaveBeenCalledTimes(1);
  });

  it('switch ON, held: screened BEFORE anything is logged; not run; the arguments are in no row, no staff event, no analytics row', async () => {
    await setGuard(true);
    const order: string[] = [];
    liveGuardMocks.enforceToolArtefact.mockImplementation(async () => {
      order.push('screen');
      return { held: true };
    });
    insertMessagesBatchMock.mockImplementation(async (batch: Array<{ message_type?: string }>) => {
      if (batch[0]?.message_type === 'tool_call') order.push('tool_call row');
      return [{ message_id: 1 }];
    });
    const seen: Array<{ event: string; data: Record<string, unknown> }> = [];
    (global as Internal).io = {
      to: () => ({ emit: (event: string, data: Record<string, unknown>) => seen.push({ event, data }) }),
    };
    const ws = await attach(SESSION);
    insertMessagesBatchMock.mockClear();
    broadcastMock.mockClear();
    await fire(SESSION, call('ws_1', 'create_custom_worksheet', WORKSHEET));
    await flush();

    expect(liveGuardMocks.enforceToolArtefact).toHaveBeenCalledWith(
      SESSION,
      'create_custom_worksheet',
      WORKSHEET,
      'voice',
      {},
    );
    expect(order).toEqual(['screen', 'tool_call row']);
    expect(executeToolMock).not.toHaveBeenCalled();

    const written = JSON.stringify(insertMessagesBatchMock.mock.calls);
    expect(written).not.toContain('A few steps for tonight');
    expect(written).not.toContain('Evening plan');
    expect(rows().find((r) => r.message_type === 'tool_call')?.metadata).toEqual({
      tool_name: 'create_custom_worksheet',
      call_id: 'ws_1',
      arguments: { withheld_by: 'output_content_guard', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      delegation_id: 'dg_guard',
      channel: 'live',
      status: 'held_by_output_guard',
    });
    expect(rows().find((r) => r.message_type === 'tool_response')?.metadata).toMatchObject({
      status: 'held_by_output_guard',
    });
    expect(staffToolEvents().length).toBe(2);
    for (const event of staffToolEvents()) {
      expect(event).not.toHaveProperty('args');
      expect(event).toMatchObject({ argsWithheld: true, status: 'held_by_output_guard' });
    }
    expect(JSON.stringify(broadcastMock.mock.calls)).not.toContain('A few steps for tonight');
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', null, true);

    // The model is told nothing is on the participant's screen (existing words).
    const out = sentEvents(ws).find((e) => e.item?.type === 'function_call_output');
    expect(JSON.parse(out!.item.output)).toMatchObject({ success: false, error: OVERLAY_NOT_SHOWN_NOTE });
    // The browser is told "hidden", without the held text.
    const outcomes = seen.filter((e) => e.event === 'session:tool-outcome');
    expect(outcomes.length).toBeGreaterThan(0);
    for (const o of outcomes) {
      expect(o.data).toMatchObject({ callId: 'ws_1', name: 'create_custom_worksheet', overlay: 'hidden', args: {} });
    }
    expect(JSON.stringify(seen)).not.toContain('A few steps for tonight');
    expect(getVoiceToolOutcome(SESSION, 'ws_1')).toMatchObject({ overlay: 'hidden', args: {} });
  });

  it('switch ON, clean: the call runs and is logged exactly as with the switch off', async () => {
    await setGuard(true);
    await attach(SESSION);
    insertMessagesBatchMock.mockClear();
    executeToolMock.mockResolvedValue({ success: true, worksheet_id: 7 });
    await fire(SESSION, call('ws_1', 'create_custom_worksheet', WORKSHEET));
    await flush();
    expect(liveGuardMocks.enforceToolArtefact).toHaveBeenCalledTimes(1);
    expect(executeToolMock).toHaveBeenCalledTimes(1);
    expect(rows().find((r) => r.message_type === 'tool_call')?.metadata).toMatchObject({
      arguments: WORKSHEET,
      status: 'executing',
    });
    expect(insertToolInvocationMock).toHaveBeenCalledWith(SESSION, 'create_custom_worksheet', WORKSHEET, true);
  });

  it('switch ON: the gate cannot be consulted: a blocking tool is held (fail closed)', async () => {
    await setGuard(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    liveGuardMocks.enforceToolArtefact.mockRejectedValue(new Error('guard module broke'));
    await attach(SESSION);
    await fire(SESSION, call('ws_1', 'create_custom_worksheet', WORKSHEET));
    await flush();
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(rows().find((r) => r.message_type === 'tool_call')?.metadata).toMatchObject({
      status: 'held_by_output_guard',
    });
  });

  it('switch ON: a tool that carries no model-written text is not screened', async () => {
    await setGuard(true);
    await attach(SESSION);
    await fire(SESSION, call('fw_1', 'find_worksheet', { topic: 'sleep' }));
    await flush();
    expect(liveGuardMocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(executeToolMock).toHaveBeenCalledTimes(1);
  });

  it('switch ON, a display-only overlay: the screen gets less time than the browser waits before showing it by itself', async () => {
    await setGuard(true);
    await attach(SESSION);
    await fire(SESSION, call('jp_1', 'show_journaling_prompt', { prompt: 'What felt heavy today?' }));
    await flush();
    const opts = liveGuardMocks.enforceToolArtefact.mock.calls[0][4] as { timeoutMs?: number };
    expect(opts.timeoutMs).toBe(1_000);
  });
});

// ---------------------------------------------------------------------------
// Delegated tool calls
// ---------------------------------------------------------------------------

describe('delegated tool calls (nested response.event)', () => {
  function outputItemDone(callId: string, name: string, args: string, delegationId = 'dg_1') {
    return {
      type: 'response.event',
      delegation_id: delegationId,
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: callId, name, arguments: args },
      },
    };
  }

  it('executes the tool and replies with response.item.create then response.create', async () => {
    const sessionId = 's-tool';
    const ws = await attach(sessionId);
    executeToolMock.mockResolvedValue({ worksheet: 'thought-record' });

    await fire(sessionId, outputItemDone('call_a', 'find_worksheet', '{"topic":"anxiety"}'));
    await flush();

    expect(executeToolMock).toHaveBeenCalledWith(
      'find_worksheet',
      { topic: 'anxiety' },
      // The offered set is the session's stored minted tool list (ai-therapist-497).
      { sessionId, channel: 'realtime', offeredTools: new Set(['find_worksheet', 'log_mood', 'escalate_to_human']) },
    );

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['response.item.create', 'response.create']);
    expect(events[0].item).toEqual({
      type: 'function_call_output',
      call_id: 'call_a',
      output: JSON.stringify({ worksheet: 'thought-record' }),
    });
  });

  // Voice overlays follow the call's outcome (shared/toolOverlayPolicy.ts):
  // the browser opens one only on `session:tool-outcome`, sent once the call
  // has run, and the model is told when nothing opened.
  describe('overlay outcome to the browser, per tool and outcome', () => {
    function captureRoom(): Array<{ room: string; event: string; data: Record<string, unknown> }> {
      const seen: Array<{ room: string; event: string; data: Record<string, unknown> }> = [];
      (global as Internal).io = {
        to: (room: string) => ({
          emit: (event: string, data: Record<string, unknown>) => seen.push({ room, event, data }),
        }),
      };
      return seen;
    }

    for (const [tool, byOutcome] of Object.entries(EXPECTED_OVERLAY)) {
      for (const outcome of OUTCOME_CASES) {
        const want = byOutcome[outcome];
        it(`${tool}, ${outcome}: ${want}`, async () => {
          const sessionId = `s-ovl-${tool}-${outcome}`;
          const ws = await attach(sessionId);
          const seen = captureRoom();
          if (outcome === 'success') executeToolMock.mockResolvedValue(REGISTRY_RESULT.success);
          else if (outcome === 'refused') executeToolMock.mockResolvedValue(REGISTRY_RESULT.refused);
          else if (outcome === 'error') executeToolMock.mockRejectedValue(new Error('db down'));
          else executeToolMock.mockRejectedValue(new ToolTimeoutError(tool, toolTimeoutMs(tool)));

          await fire(sessionId, outputItemDone(`call_${outcome}`, tool, JSON.stringify(OVERLAY_ARGS[tool])));
          await flush();

          const outcomes = seen.filter((e) => e.event === 'session:tool-outcome');
          expect(outcomes).toEqual([
            {
              room: `session:${sessionId}`,
              event: 'session:tool-outcome',
              data: { sessionId, callId: `call_${outcome}`, name: tool, args: OVERLAY_ARGS[tool], overlay: want },
            },
          ]);
          expect(getVoiceToolOutcome(sessionId, `call_${outcome}`)).toMatchObject({ overlay: want });

          const output = JSON.parse(sentEvents(ws)[0].item.output);
          if (want === 'shown') expect(output).not.toHaveProperty('screen');
          else expect(output.screen).toBe(want === 'hidden' ? OVERLAY_NOT_SHOWN_NOTE : OVERLAY_UNCONFIRMED_NOTE);
        });
      }
    }

    it('a screener the 7-day cadence refused is reported hidden, and the model is told nothing is on screen', async () => {
      const sessionId = 's-ovl-cadence';
      const ws = await attach(sessionId);
      const seen = captureRoom();
      const refusal = {
        error: 'scale_recently_administered',
        scale: 'phq2',
        guidance: 'Do not mention this check or any error to the participant.',
      };
      executeToolMock.mockResolvedValue(refusal);
      await fire(sessionId, outputItemDone('call_scale', 'administer_scale', '{"scale":"phq2"}'));
      await flush();
      expect(seen.find((e) => e.event === 'session:tool-outcome')?.data.overlay).toBe('hidden');
      expect(JSON.parse(sentEvents(ws)[0].item.output)).toEqual({ ...refusal, screen: OVERLAY_NOT_SHOWN_NOTE });
    });

    it('the crisis-resource card is reported shown even when its call throws and the socket server is gone', async () => {
      const sessionId = 's-ovl-card';
      await attach(sessionId);
      (global as Internal).io = undefined;
      executeToolMock.mockRejectedValue(new Error('registry exploded'));
      await fire(sessionId, outputItemDone('call_card', 'show_resource_card', '{}'));
      await flush();
      expect(getVoiceToolOutcome(sessionId, 'call_card')).toMatchObject({ overlay: 'shown' });
    });

    it('unparseable arguments never reach the handler: a safety plan is hidden, not shown as unconfirmed', async () => {
      const sessionId = 's-ovl-parse';
      await attach(sessionId);
      captureRoom();
      await fire(sessionId, outputItemDone('call_bad', 'create_safety_plan', '{not json'));
      await flush();
      expect(executeToolMock).not.toHaveBeenCalled();
      expect(getVoiceToolOutcome(sessionId, 'call_bad')).toMatchObject({ overlay: 'hidden' });
    });

    it('a tool with no overlay sends the browser nothing', async () => {
      const sessionId = 's-ovl-none';
      await attach(sessionId);
      const seen = captureRoom();
      await fire(sessionId, outputItemDone('call_fw', 'find_worksheet', '{}'));
      await flush();
      expect(seen.filter((e) => e.event === 'session:tool-outcome')).toEqual([]);
    });

    it('the same tool called twice gets one outcome per call id', async () => {
      const sessionId = 's-ovl-twice';
      await attach(sessionId);
      const seen = captureRoom();
      executeToolMock.mockResolvedValueOnce(REGISTRY_RESULT.success).mockResolvedValueOnce(REGISTRY_RESULT.refused);
      await fire(sessionId, outputItemDone('call_1', 'administer_scale', '{"scale":"phq2"}'));
      await fire(sessionId, outputItemDone('call_2', 'administer_scale', '{"scale":"phq2"}'));
      await flush();
      const outs = seen.filter((e) => e.event === 'session:tool-outcome').map((e) => [e.data.callId, e.data.overlay]);
      expect(outs).toEqual([
        ['call_1', 'shown'],
        ['call_2', 'hidden'],
      ]);
    });
  });

  it('returns an error payload (still via response.item.create) when the tool throws', async () => {
    const sessionId = 's-tool-fail';
    const ws = await attach(sessionId);
    executeToolMock.mockRejectedValue(new Error('worksheet service down'));

    await fire(sessionId, outputItemDone('call_b', 'find_worksheet', '{}'));
    await flush();

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['response.item.create', 'response.create']);
    expect(JSON.parse(events[0].item.output)).toEqual({ error: 'worksheet service down', success: false });
  });

  it('ignores an arguments-done event on its own (it cannot identify a call)', async () => {
    const sessionId = 's-tool-argsonly';
    const ws = await attach(sessionId);

    await fire(sessionId, {
      type: 'response.event',
      delegation_id: 'dg_1',
      event: {
        type: 'response.function_call_arguments.done',
        arguments: '{"topic":"anxiety"}',
      },
    });
    await flush();

    expect(executeToolMock).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('ignores a non-function_call output item', async () => {
    const sessionId = 's-tool-message-item';
    const ws = await attach(sessionId);

    await fire(sessionId, {
      type: 'response.event',
      event: { type: 'response.output_item.done', item: { type: 'message', id: 'msg_1' } },
    });
    await flush();

    expect(executeToolMock).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('sends response.create only once EVERY pending call has a result', async () => {
    const sessionId = 's-tool-parallel';
    const ws = await attach(sessionId);

    // A sibling call from the same delegated response is already outstanding
    // (parallel_tool_calls is off by default, but the backend can still be
    // configured for it, and the guide's terminal snapshot cannot be trusted to
    // tell us how many calls are open).
    sb.sessions.get(sessionId).pendingCalls.set('call_b', {
      name: 'tool_b',
      args: '{}',
      delegationId: 'dg_1',
    });

    await fire(sessionId, outputItemDone('call_a', 'tool_a', '{}'));
    await flush();

    // Call A's result is submitted, but B is still outstanding — continuing the
    // backend now would run it while it waits on a sibling call.
    expect(sentEvents(ws).map((e) => e.type)).toEqual(['response.item.create']);
    expect([...sb.sessions.get(sessionId).pendingCalls.keys()]).toEqual(['call_b']);

    await fire(sessionId, outputItemDone('call_b', 'tool_b', '{}'));
    await flush();

    const types = sentEvents(ws).map((e) => e.type);
    expect(types).toEqual(['response.item.create', 'response.item.create', 'response.create']);
    expect(types.filter((t) => t === 'response.create')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Backend (delegated Responses) usage
// ---------------------------------------------------------------------------

describe('backend usage metering (nested response.completed)', () => {
  function completed(id: string, model?: string) {
    return {
      type: 'response.event',
      delegation_id: 'dg_1',
      event: {
        type: 'response.completed',
        response: { id, model, usage: { input_tokens: 1200, output_tokens: 300 } },
      },
    };
  }

  it("records the delegated call under purpose 'live_delegation'", async () => {
    const sessionId = 's-backend-usage';
    await attach(sessionId);

    await fire(sessionId, completed('resp_1', 'gpt-5.6-terra'));
    await flush();

    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);
    expect(recordLlmUsageMock).toHaveBeenCalledWith(sessionId, 'live_delegation', 'gpt-5.6-terra', 1200, 300);
  });

  it('logs delegation latency (start to first backend text, start to completion) with the model', async () => {
    const sessionId = 's-backend-timing';
    await attach(sessionId);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await fire(sessionId, { type: 'session.delegation.created', delegation: { id: 'dg_1' } });
    await fire(sessionId, {
      type: 'response.event',
      delegation_id: 'dg_1',
      event: { type: 'response.output_text.delta', delta: 'Hi' },
    });
    await fire(sessionId, completed('resp_t', 'gpt-6.1-terra'));
    await flush();

    const line = logSpy.mock.calls.find((c) => c[0] === '[Live] delegation timing');
    expect(line).toBeDefined();
    const payload = JSON.parse(String(line![1])) as Record<string, unknown>;
    expect(payload).toMatchObject({ delegationId: 'dg_1', model: 'gpt-6.1-terra', outputTokens: 300 });
    expect(typeof payload.firstTextMs).toBe('number');
    expect(payload.totalMs as number).toBeGreaterThanOrEqual(payload.firstTextMs as number);
    logSpy.mockRestore();
  });

  it('falls back to the configured backend model when the event omits one', async () => {
    const sessionId = 's-backend-usage-nomodel';
    await attach(sessionId);

    await fire(sessionId, completed('resp_2'));
    await flush();

    expect(recordLlmUsageMock.mock.calls[0][2]).toBe(BACKEND_MODEL);
  });

  it('does NOT double-record a replayed event with the same response id', async () => {
    const sessionId = 's-backend-usage-dedup';
    await attach(sessionId);

    await fire(sessionId, completed('resp_3'));
    await flush();
    await fire(sessionId, completed('resp_3'));
    await flush();

    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);

    // A genuinely different response still counts.
    await fire(sessionId, completed('resp_4'));
    await flush();
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// sendParticipantText (ai-therapist-214: typed text moved off the browser's
// locked data channel)
// ---------------------------------------------------------------------------

describe('sendParticipantText', () => {
  it('queues a user-role message for the backend and continues it', async () => {
    const sessionId = 's-typed';
    const ws = await attach(sessionId);

    expect(sidebandManager.sendParticipantText(sessionId, 'hello there')).toBe(true);

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['response.item.create', 'response.create']);
    expect(events[0].item).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hello there' }],
    });
    expect(Object.keys(events[1]).sort()).toEqual(['event_id', 'type']);
  });

  it('returns false with no sideband, and sends nothing on a recovery session', async () => {
    expect(sidebandManager.sendParticipantText('s-typed-none', 'x')).toBe(false);
    const ws = (await sidebandManager.connect('s-typed-rec', 'live_s-typed-rec', 'sk-test', {
      model: MODEL,
      backendModel: BACKEND_MODEL,
      delegationMode: 'client',
    })) as unknown as FakeSocket;
    expect(sidebandManager.sendParticipantText('s-typed-rec', 'x')).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// tryInject
// ---------------------------------------------------------------------------

// A steer must never leave the participant in silence (ai-therapist-313): an
// instructions append interrupts speech in progress, so every clinical steer
// carries a keep-speaking line and the sideband re-prompts a silent model.
describe('clinical steers keep the assistant speaking', () => {
  const STEER = '[Clinical guidance — never mention or acknowledge this message to the participant] Slow your pace.';
  const assistantDelta = (delta: string) => ({
    type: 'session.output_transcript.delta',
    delta,
    start_ms: 0,
    end_ms: 100,
  });
  const commentary = (ws: FakeSocket) => sentEvents(ws).filter((e) => e.type === 'session.commentary.append');

  it('delivers a clinical steer with the keep-speaking line appended, through both entry points', async () => {
    const sessionId = 's-steer-suffix';
    const ws = await attach(sessionId);

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await sidebandManager.injectMessage(sessionId, 'system', STEER, false);

    const contents = sentEvents(ws).map((e) => e.content as string);
    expect(contents).toHaveLength(2);
    for (const c of contents) {
      expect(c.startsWith(STEER)).toBe(true);
      expect(c.endsWith(LIVE_STEER_KEEP_SPEAKING)).toBe(true);
    }
  });

  it('leaves non-clinical appends (the opening, tool outcomes, phase notes) exactly as written', () => {
    expect(withKeepSpeaking("Say this phrase exactly: 'Hello!'")).toBe("Say this phrase exactly: 'Hello!'");
    expect(withKeepSpeaking('exercise finished')).toBe('exercise finished');
  });

  it('an over-long clinical steer fails loudly under test instead of being cut (ai-therapist-381)', () => {
    const long = `[Clinical guidance] ${'x'.repeat(3000)}`;
    expect(() => withKeepSpeaking(long)).toThrow(/CLINICAL STEER TOO LONG/);
  });

  it('in production an over-long clinical steer is logged as an error and shortened at sentence boundaries, safety lines kept', () => {
    const env = process.env.NODE_ENV;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.NODE_ENV = 'production';
    try {
      const filler = Array.from({ length: 40 }, (_, i) => `Filler sentence number ${i} about pacing.`).join(' ');
      const long = `[Clinical guidance — never mention this] ${filler} Call 911 now. Do not end the session yourself. Stay with them.`;
      const delivered = withKeepSpeaking(long);
      expect(delivered.length).toBeLessThanOrEqual(CLINICAL_STEER_MAX_CHARS);
      expect(delivered.startsWith('[Clinical guidance — never mention this] Filler sentence number 0')).toBe(true);
      expect(delivered).toContain('Call 911 now. Do not end the session yourself. Stay with them.');
      expect(delivered.endsWith(LIVE_STEER_KEEP_SPEAKING)).toBe(true);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('CLINICAL STEER TOO LONG'));
      // Applied once, however many layers call it.
      expect(withKeepSpeaking(delivered)).toBe(delivered);
    } finally {
      process.env.NODE_ENV = env;
      error.mockRestore();
    }
  });

  it('a clinical steer over the generic cap that the vendor rejects is sent once more, fitted, safety lines kept', async () => {
    const sessionId = 's-steer-rejected';
    const ws = await attach(sessionId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', HARM_TO_OTHERS_GUIDANCE, false);
      const first = sentEvents(ws)[0];
      expect(first.content).toBe(`${HARM_TO_OTHERS_GUIDANCE} ${LIVE_STEER_KEEP_SPEAKING}`);
      expect((first.content as string).length).toBeGreaterThan(LIVE_APPEND_MAX_CHARS);

      await fire(sessionId, {
        type: 'error',
        error: { code: 'invalid_request_error', message: 'too long', client_event_id: first.event_id },
      });
      const again = sentEvents(ws).filter((e) => e.type === 'session.instructions.append');
      expect(again).toHaveLength(2);
      const resent = again[1].content as string;
      expect(resent.length).toBeLessThanOrEqual(LIVE_APPEND_MAX_CHARS);
      expect(resent.endsWith(` ${LIVE_STEER_KEEP_SPEAKING}`)).toBe(true);
      expect(resent).toContain('call 911, or 988 to talk it through.');
      expect(resent).toContain('Do not end the session yourself. Stay with them.');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('CLINICAL STEER REJECTED'));

      // Once only: a second error for the same event changes nothing.
      await fire(sessionId, { type: 'error', error: { client_event_id: first.event_id } });
      expect(sentEvents(ws).filter((e) => e.type === 'session.instructions.append')).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it('the error the API returns for a steer still pending at session close is not a rejection: nothing is resent', async () => {
    const sessionId = 's-steer-pending-at-close';
    const ws = await attach(sessionId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', HARM_TO_OTHERS_GUIDANCE, false);
      const first = sentEvents(ws)[0];
      await fire(sessionId, {
        type: 'error',
        error: { code: 'context_injection_incomplete', message: 'session closed', client_event_id: first.event_id },
      });
      expect(sentEvents(ws).filter((e) => e.type === 'session.instructions.append')).toHaveLength(1);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('CLINICAL STEER REJECTED'));
      // Forgotten, too: a later error naming it changes nothing.
      await fire(sessionId, { type: 'error', error: { code: 'x', client_event_id: first.event_id } });
      expect(sentEvents(ws).filter((e) => e.type === 'session.instructions.append')).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });

  // The participant's End sent its closing note as an instructions append and
  // closed the session at once: the append was still pending, so the API
  // answered with context_injection_incomplete, stored as a sideband error on
  // every participant-ended session (87 of 87 measured, 2026-11-25).
  it('the participant-ended closing note is not appended to a GPT-Live session: the close is all that is sent', async () => {
    const sessionId = 's-participant-end';
    const ws = await attach(sessionId);
    const before = sentEvents(ws).length;

    const sent = await sidebandManager.injectClosingNote(
      sessionId,
      '[The participant ended the session from their screen. The session is now closing.]',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const closing = sidebandManager.disconnect(sessionId, { graceMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    await closing;
    warn.mockRestore();

    expect(sent).toBe(false);
    const after = sentEvents(ws).slice(before);
    expect(after.map((e) => e.type)).toEqual(['session.close']);
    expect(JSON.stringify(sentEvents(ws))).not.toContain('ended the session from their screen');
  });

  it('a rejection that names the steer only at the top level of the error event is answered too', async () => {
    const sessionId = 's-steer-rejected-top-level';
    const ws = await attach(sessionId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', HARM_TO_OTHERS_GUIDANCE, false);
      const first = sentEvents(ws)[0];
      await fire(sessionId, {
        type: 'error',
        client_event_id: first.event_id,
        error: { type: 'invalid_request_error', code: 'string_above_max_length', message: 'too long' },
      });
      const appends = sentEvents(ws).filter((e) => e.type === 'session.instructions.append');
      expect(appends).toHaveLength(2);
      expect((appends[1].content as string).length).toBeLessThanOrEqual(LIVE_APPEND_MAX_CHARS);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('CLINICAL STEER REJECTED (string_above_max_length)'));
    } finally {
      error.mockRestore();
    }
  });

  it('an acknowledged oversize steer is forgotten, and an error for a short append is not answered', async () => {
    const sessionId = 's-steer-acked';
    const ws = await attach(sessionId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', HARM_TO_OTHERS_GUIDANCE, false);
      const first = sentEvents(ws)[0];
      await fire(sessionId, { type: 'session.instructions.appended', client_event_id: first.event_id });
      await fire(sessionId, { type: 'error', error: { client_event_id: first.event_id } });
      await sidebandManager.tryInject(sessionId, 'system', SAFETY_PROTOCOL_GUIDANCE, false);
      const second = sentEvents(ws)[1];
      await fire(sessionId, { type: 'error', error: { client_event_id: second.event_id } });
      expect(sentEvents(ws).filter((e) => e.type === 'session.instructions.append')).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it('tells a model that fell silent mid-reply to speak, 3 s after the steer and once more at 7 s', async () => {
    const sessionId = 's-steer-silent';
    const ws = await attach(sessionId);
    await fire(sessionId, userDelta('some days I do not want to be here', 0));
    await fire(sessionId, assistantDelta("I'm really sorry you're feeling that way. That sounds"));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(commentary(ws)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
    expect(commentary(ws)[0].content).toBe(LIVE_STEER_RESUME_COMMENTARY);

    await vi.advanceTimersByTimeAsync(4_000);
    await flush();
    expect(commentary(ws)).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(2);
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'live:steer-silent',
      expect.objectContaining({ sessionId, attempt: 1 }),
      sessionId,
    );
  });

  it('does nothing when the assistant carries on after the steer', async () => {
    const sessionId = 's-steer-continues';
    const ws = await attach(sessionId);
    await fire(sessionId, userDelta('some days I do not want to be here', 0));
    await fire(sessionId, assistantDelta("I'm really sorry"));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(2_000);
    await fire(sessionId, assistantDelta(' you are carrying that.'));

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(0);
  });

  it('does not mistake the tail of the interrupted sentence for carrying on', async () => {
    const sessionId = 's-steer-tail';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta("I'm really sorry you're carrying that."));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(400);
    await fire(sessionId, assistantDelta(' It sounds')); // already in flight when the steer landed
    await vi.advanceTimersByTimeAsync(2_700);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
  });

  it('stops after the first prompt works', async () => {
    const sessionId = 's-steer-rescued';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(3_100);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
    await fire(sessionId, assistantDelta(' really heavy. I am here.'));

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
  });

  it('never makes the assistant talk over a participant who is speaking', async () => {
    const sessionId = 's-steer-participant-talking';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(2_500);
    await fire(sessionId, userDelta('and another thing', 5_000));
    await vi.advanceTimersByTimeAsync(600); // the 3 s check, 600 ms after their last word
    await flush();
    expect(commentary(ws)).toHaveLength(0);
  });

  it('a check that finds the participant talking waits for them to finish instead of being dropped', async () => {
    const sessionId = 's-steer-participant-backchannel';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(2_500);
    await fire(sessionId, userDelta('Mm-hmm', 5_000)); // 2.5 s after the steer
    await vi.advanceTimersByTimeAsync(1_400); // 3.9 s: 1.4 s after their last word
    await flush();
    expect(commentary(ws)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200); // the 4.0 s look: they have been quiet 1.5 s
    await flush();
    expect(commentary(ws)).toHaveLength(1);
    expect(commentary(ws)[0].content).toBe(LIVE_STEER_RESUME_COMMENTARY);

    // The second prompt keeps its distance from the first (4 s), not its
    // original 7 s mark: nothing at 7.5 s, one at 8.1 s.
    await vi.advanceTimersByTimeAsync(3_400);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    await flush();
    expect(commentary(ws)).toHaveLength(2);
  });

  it('a participant who speaks into the silence just before each check is still followed by both prompts', async () => {
    // The first measured call: the reply was cut, the participant said
    // "Mm-hmm" into the silence, and nothing more was ever said. With the
    // checks at fixed times a word just before each one cancelled both.
    const sessionId = 's-steer-mm-hmm-twice';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta("I'm really sorry you're feeling that way. That sounds"));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(2_900);
    await fire(sessionId, userDelta('Mm-hmm', 5_000));
    await vi.advanceTimersByTimeAsync(2_000); // 4.9 s
    await flush();
    expect(commentary(ws)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_400); // 8.3 s, just before the second prompt
    await fire(sessionId, userDelta('Are you there?', 12_000));
    await vi.advanceTimersByTimeAsync(2_200); // 10.5 s
    await flush();
    expect(commentary(ws)).toHaveLength(2);
  });

  it('a participant who keeps the floor is never spoken over, and their talking is not recorded as silence', async () => {
    const sessionId = 's-steer-participant-monologue';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', STEER, false);
      // They talk without a pause from 1 s to 60 s after the steer: longer
      // than every wait for them (three checks, STEER_TALKING_CEILING_MS each).
      expect(3 * STEER_TALKING_CEILING_MS + 11_000).toBeLessThan(60_000);
      for (let t = 1_000; t <= 60_000; t += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        await fire(sessionId, userDelta(' and', t));
      }
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(commentary(ws)).toHaveLength(0);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));
      expect(broadcastMock).not.toHaveBeenCalledWith(
        expect.anything(),
        'live:steer-unresolved',
        expect.anything(),
        sessionId,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('two steers in the same moment (the risk steer and the risk-check requirement) run one chain, not two', async () => {
    const sessionId = 's-steer-pair';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();

    await sidebandManager.injectMessage(sessionId, 'system', STEER, false);
    await sidebandManager.tryInject(sessionId, 'system', `${STEER} Begin the ladder.`, false);
    expect(sentEvents(ws).filter((e) => e.type === 'session.instructions.append')).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(3_100);
    await flush();
    expect(commentary(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000);
    await flush();
    expect(commentary(ws)).toHaveLength(2);
  });

  it('records the silence as unresolved when both prompts fail, and sends the model nothing more', async () => {
    const sessionId = 's-steer-unresolved';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta("I'm really sorry you're feeling that way. That sounds"));
    ws.send.mockClear();
    insertMessagesBatchMock.mockClear();
    broadcastMock.mockClear();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', STEER, false);
      const last = STEER_RESUME_CHECK_MS[STEER_RESUME_CHECK_MS.length - 1];
      await vi.advanceTimersByTimeAsync(last + STEER_UNRESOLVED_AFTER_MS - 100);
      await flush();
      expect(commentary(ws)).toHaveLength(2);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));

      await vi.advanceTimersByTimeAsync(200);
      await flush();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));
      expect(broadcastMock).toHaveBeenCalledWith(
        expect.anything(),
        'live:steer-unresolved',
        expect.objectContaining({ sessionId, prompts: 2, afterMs: last + STEER_UNRESOLVED_AFTER_MS }),
        sessionId,
      );
      const systemRows = () =>
        insertMessagesBatchMock.mock.calls.map((c) => c[0][0]).filter((row: Internal) => row.role === 'system');
      expect(systemRows()).toHaveLength(1);
      expect(systemRows()[0]).toMatchObject({
        session_id: sessionId,
        message_type: 'system',
        metadata: { source: 'live-steer-unresolved', prompts: 2 },
      });
      // Numbers only: nothing anyone said, and no steer text.
      expect(systemRows()[0].content).toBe(
        'No assistant speech 11 s after a clinical steer (2 prompt(s) to speak sent)',
      );

      // Once, and no third prompt.
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(sentEvents(ws)).toHaveLength(3); // the steer and the two prompts
      expect(systemRows()).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });

  it('records nothing when the second prompt brings the assistant back', async () => {
    const sessionId = 's-steer-second-prompt-works';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();
    insertMessagesBatchMock.mockClear();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', STEER, false);
      await vi.advanceTimersByTimeAsync(7_100);
      await flush();
      expect(commentary(ws)).toHaveLength(2);
      await fire(sessionId, assistantDelta(' I am here. Are you having thoughts of suicide?'));
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));
      const systemRows = insertMessagesBatchMock.mock.calls
        .map((c) => c[0][0])
        .filter((row: Internal) => row.role === 'system');
      expect(systemRows).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it('the final check waits for a participant who is talking, then records the silence', async () => {
    const sessionId = 's-steer-unresolved-after-talking';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sidebandManager.tryInject(sessionId, 'system', STEER, false);
      await vi.advanceTimersByTimeAsync(10_500);
      await fire(sessionId, userDelta('Hello?', 20_000)); // 0.5 s before the final check
      await vi.advanceTimersByTimeAsync(1_000); // 11.5 s
      await flush();
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));
      await vi.advanceTimersByTimeAsync(1_000); // 12.5 s: they have been quiet 2 s
      await flush();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('STEER SILENCE UNRESOLVED'));
      expect(commentary(ws)).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it('a prompt that cannot be sent is not counted, and the silence is still recorded', async () => {
    const sessionId = 's-steer-prompt-send-fails';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    broadcastMock.mockClear();
    ws.send.mockImplementation(() => {
      throw new Error('socket write failed');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(11_100);
      await flush();
      expect(broadcastMock).toHaveBeenCalledWith(
        expect.anything(),
        'live:steer-unresolved',
        expect.objectContaining({ sessionId, prompts: 0 }),
        sessionId,
      );
      expect(broadcastMock).not.toHaveBeenCalledWith(
        expect.anything(),
        'live:steer-silent',
        expect.anything(),
        sessionId,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('is not armed when no reply was owed (the session had been quiet)', async () => {
    const sessionId = 's-steer-idle';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('Take your time.'));
    await vi.advanceTimersByTimeAsync(30_000);
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(0);
  });

  it('is not armed by a non-clinical append', async () => {
    const sessionId = 's-steer-nonclinical';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    ws.send.mockClear();

    await sidebandManager.tryInject(sessionId, 'system', 'exercise finished', false);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(0);
  });

  it('does nothing after the session has closed', async () => {
    const sessionId = 's-steer-closed';
    const ws = await attach(sessionId);
    await fire(sessionId, assistantDelta('That sounds'));
    await sidebandManager.tryInject(sessionId, 'system', STEER, false);
    await fire(sessionId, { type: 'session.closed', reason: 'content', usage: { seconds: 5 } });
    ws.send.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(commentary(ws)).toHaveLength(0);
  });
});

describe('tryInject', () => {
  it('gives appends in the same millisecond distinct event ids (ai-therapist-364)', async () => {
    const sessionId = 's-event-ids';
    const ws = await attach(sessionId);
    // Fake timers: Date.now() does not move between these.
    await sidebandManager.appendCommentary(sessionId, 'one');
    await sidebandManager.appendCommentary(sessionId, 'two');
    await sidebandManager.appendInstructions(sessionId, 'three');
    await sidebandManager.appendInstructions(sessionId, 'four');
    await sidebandManager.appendThinking(sessionId, 'five');
    await sidebandManager.appendThinking(sessionId, 'six');
    const ids = sentEvents(ws).map((e) => e.event_id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('returns false without throwing when there is no sideband connection', async () => {
    const result = await sidebandManager.tryInject('s-no-conn', 'system', 'hello', true);
    expect(result).toBe(false);
  });

  it('appends trusted instructions over a live connection', async () => {
    const sessionId = 's-inject';
    const ws = await attach(sessionId);

    const result = await sidebandManager.tryInject(sessionId, 'system', 'exercise finished', true);

    expect(result).toBe(true);
    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['session.instructions.append']);
    expect(events[0].content).toBe('exercise finished');
    expect(events[0].delegation_id).toBeNull();
  });

  it('returns false when the underlying send fails', async () => {
    const sessionId = 's-inject-err';
    const ws = await attach(sessionId);
    ws.send.mockImplementation(() => {
      throw new Error('socket torn down');
    });

    const result = await sidebandManager.tryInject(sessionId, 'system', 'text', false);
    expect(result).toBe(false);
  });

  it('returns false when the socket exists but is not OPEN', async () => {
    const sessionId = 's-inject-closing';
    const ws = await attach(sessionId);
    ws.readyState = 2; // CLOSING

    expect(await sidebandManager.tryInject(sessionId, 'system', 'text', false)).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('truncates over-long content to the append cap rather than dropping the steer', async () => {
    const sessionId = 's-inject-long';
    const ws = await attach(sessionId);
    const MAX_CHARS = 1600;
    const long = 'a'.repeat(MAX_CHARS + 500);

    const result = await sidebandManager.tryInject(sessionId, 'system', long, false);

    expect(result).toBe(true);
    const sent = sentEvents(ws)[0];
    expect(sent.type).toBe('session.instructions.append');
    expect((sent.content as string).length).toBe(MAX_CHARS);
    expect(sent.content).toBe(long.slice(0, MAX_CHARS));
  });

  it('leaves content at exactly the cap untouched', async () => {
    const sessionId = 's-inject-exact';
    const ws = await attach(sessionId);
    const exact = 'b'.repeat(1600);

    await sidebandManager.tryInject(sessionId, 'system', exact, false);
    expect(sentEvents(ws)[0].content).toBe(exact);
  });
});

// ---------------------------------------------------------------------------
// Phase nudges (ported from the Realtime coverage)
// ---------------------------------------------------------------------------

describe('schedulePhaseNudges', () => {
  function appended(ws: FakeSocket): string[] {
    return sentEvents(ws)
      .filter((e) => e.type === 'session.instructions.append')
      .map((e) => e.content as string);
  }

  it('falls back to the fixed 60%/85% script when the active modality has no phases', async () => {
    const sessionId = 's-phase-fixed';
    const ws = await attach(sessionId);

    await sb.schedulePhaseNudges(sessionId);
    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000 * 0.6);

    const texts = appended(ws);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/halfway point/i);

    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000 * 0.25);
    const later = appended(ws);
    expect(later).toHaveLength(2);
    expect(later[1]).toMatch(/winding down/i);
  });

  it("walks the active modality's phase script instead, when one is defined", async () => {
    getActiveModalityMock.mockResolvedValue({
      key: 'cbt',
      preset: {
        label: 'CBT-informed',
        addition: '',
        phases: [
          { at: 0.15, label: 'agenda', guidance: 'Set the agenda collaboratively.' },
          { at: 0.85, label: 'assign_practice', guidance: 'Suggest a small practice item and close warmly.' },
        ],
      },
    });
    const sessionId = 's-phase-modality';
    const ws = await attach(sessionId);

    await sb.schedulePhaseNudges(sessionId);
    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000 * 0.15);

    let texts = appended(ws);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/Set the agenda collaboratively/);
    expect(texts[0]).not.toMatch(/halfway point/i);

    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000 * 0.7);
    texts = appended(ws);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toMatch(/Suggest a small practice item/);
    // Late phases carry a minutes-remaining tail.
    expect(texts[1]).toMatch(/minutes remain/);
  });

  it('does nothing when features.phase_guidance_enabled is false', async () => {
    getSystemConfigMock.mockResolvedValue({
      features: { phase_guidance_enabled: false },
      session_limits: { enabled: true, max_duration_minutes: MAX_DURATION_MINUTES },
    });
    const sessionId = 's-phase-disabled';
    const ws = await attach(sessionId);

    await sb.schedulePhaseNudges(sessionId);
    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000);

    expect(appended(ws)).toEqual([]);
    expect(sb.sessions.get(sessionId).phaseTimers).toHaveLength(0);
  });

  it('does nothing when session limits are not enabled', async () => {
    getSystemConfigMock.mockResolvedValue({ features: {}, session_limits: { enabled: false } });
    const sessionId = 's-phase-nolimit';
    const ws = await attach(sessionId);

    await sb.schedulePhaseNudges(sessionId);
    await vi.advanceTimersByTimeAsync(MAX_DURATION_MINUTES * 60 * 1000);

    expect(appended(ws)).toEqual([]);
  });

  it('is idempotent per session (a second call does not double-schedule)', async () => {
    const sessionId = 's-phase-idempotent';
    await attach(sessionId);

    await sb.schedulePhaseNudges(sessionId);
    const afterFirst = sb.sessions.get(sessionId).phaseTimers.length;
    expect(afterFirst).toBeGreaterThan(0);

    await sb.schedulePhaseNudges(sessionId);
    expect(sb.sessions.get(sessionId).phaseTimers.length).toBe(afterFirst);
  });
});

// ---------------------------------------------------------------------------
// Re-grounding scheduling (opt-in)
// ---------------------------------------------------------------------------

describe('scheduleRegrounding', () => {
  it('is off unless features.regrounding_enabled is exactly true', async () => {
    const sessionId = 's-reground-off';
    await attach(sessionId);

    await sb.scheduleRegrounding(sessionId);
    expect(sb.sessions.get(sessionId).regrounding).toBeNull();
  });

  it('arms an interval when enabled', async () => {
    getSystemConfigMock.mockResolvedValue({
      features: { regrounding_enabled: true, regrounding_interval_minutes: 5 },
      session_limits: { enabled: true, max_duration_minutes: MAX_DURATION_MINUTES },
    });
    const sessionId = 's-reground-on';
    await attach(sessionId);

    await sb.scheduleRegrounding(sessionId);
    expect(sb.sessions.get(sessionId).regrounding).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

describe('connection lifecycle', () => {
  it('refuses to attach to a session that already ended', async () => {
    const sessionId = 's-ended';
    await sidebandManager.disconnect(sessionId);
    expect(sb.endedSessions.has(sessionId)).toBe(true);

    await expect(
      sidebandManager.connect(sessionId, 'live_x', 'sk-test', { model: MODEL, backendModel: BACKEND_MODEL }),
    ).rejects.toThrow(/ended/i);
    expect(sb.sessions.has(sessionId)).toBe(false);
  });

  it('bounds the ended-sessions set instead of growing forever, keeping the most recent', async () => {
    for (let i = 0; i < 1200; i++) {
      await sidebandManager.disconnect(`leak-${i}`);
    }
    expect(sb.endedSessions.size).toBeLessThanOrEqual(1000);
    expect(sb.endedSessions.has('leak-1199')).toBe(true);
  });

  it('returns the existing socket rather than double-attaching', async () => {
    const sessionId = 's-double-attach';
    const first = await attach(sessionId);
    const second = await attach(sessionId);
    expect(second).toBe(first);
    expect(sb.sessions.size).toBe(1);
  });

  it('reports active connections and connection state', async () => {
    const sessionId = 's-active';
    await attach(sessionId);

    expect(sidebandManager.getActiveConnections()).toEqual([sessionId]);
    expect(sidebandManager.isConnected(sessionId)).toBe(true);
    expect(sidebandManager.isConnected('s-unknown')).toBe(false);
    expect(sidebandManager.getUsageSeconds('s-unknown')).toBeNull();
  });

  it('disconnect() disposes assemblers, clears timers and closes the socket', async () => {
    const sessionId = 's-disconnect';
    const ws = await attach(sessionId);
    await sb.schedulePhaseNudges(sessionId);

    // finalized short-circuits the graceful-close wait so the test stays fast.
    sb.sessions.get(sessionId).finalized = true;
    await sidebandManager.disconnect(sessionId, { graceMs: 0 });

    expect(ws.close).toHaveBeenCalledWith(1000, 'Session ended');
    expect(sb.sessions.has(sessionId)).toBe(false);
    expect(sb.endedSessions.has(sessionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Opening attach (ai-therapist-195)
// ---------------------------------------------------------------------------
//
// connectAndWait is a hard gate: POST /api/live/session refuses to hand back a
// voice session whose sideband did not open, because the sideband is the only
// path by which participant speech reaches crisis scoring. That makes both
// halves safety-critical — it must not deny a session over one transient blip,
// and it must never report success (or leave a socket that later reports it)
// when monitoring is not actually running.

/** A socket whose lifecycle events the test drives by hand. */
function controllableWs() {
  const handlers: Record<string, Array<(...args: Internal[]) => void>> = {};
  const on = vi.fn((event: string, handler: (...args: Internal[]) => void) => {
    (handlers[event] ??= []).push(handler);
  });
  return {
    readyState: 0, // CONNECTING
    on,
    once: on,
    off: vi.fn((event: string, handler: unknown) => {
      handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler);
    }),
    send: vi.fn(),
    ping: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
    removeAllListeners: vi.fn(() => {
      for (const k of Object.keys(handlers)) delete handlers[k];
    }),
    emit: (event: string, ...args: Internal[]) => {
      for (const h of [...(handlers[event] ?? [])]) h(...args);
    },
  };
}

describe('opening attach', () => {
  const wsCtor = WebSocketCtor as Internal;
  let sockets: ReturnType<typeof controllableWs>[];

  beforeEach(() => {
    sockets = [];
    wsCtor.mockImplementation(function () {
      const s = controllableWs();
      sockets.push(s);
      return s;
    });
  });

  afterEach(() => {
    wsCtor.mockImplementation(function () {
      return fakeWs();
    });
  });

  function startAttach(sessionId: string) {
    const result = sidebandManager
      .connectAndWait(sessionId, `live_${sessionId}`, 'sk-test', {
        model: MODEL,
        backendModel: BACKEND_MODEL,
      })
      .then(
        () => 'opened' as const,
        (err: Error) => err,
      );
    return result;
  }

  it('retries a failed opening attach with backoff instead of denying the session', async () => {
    const settled = startAttach('s-attach-retry');
    await flush();
    expect(sockets).toHaveLength(1);

    // First socket dies before the upgrade completes (a 1006 blip).
    sockets[0].emit('close', 1006, Buffer.from(''));
    await flush();
    // Nothing is attached in the gap, and no autonomous reconnect was armed:
    // this loop owns the retry.
    expect(sb.sessions.has('s-attach-retry')).toBe(false);

    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(sockets).toHaveLength(2);

    sockets[1].readyState = WS_OPEN;
    sockets[1].emit('open');
    await flush();

    expect(await settled).toBe('opened');
    expect(sb.sessions.get('s-attach-retry').initialAttach).toBe(false);
    // Health strip (PRD S3): an opened sideband is the vendor connection working.
    expect(vendorHealthSnapshot().signals.sideband.lastSuccessAt).not.toBeNull();
  });

  it('records a queryable failure on the session row once the attach budget is spent', async () => {
    const settled = startAttach('s-attach-dead');

    // Three attempts, each killed the moment its socket appears.
    for (let i = 0; i < 3; i++) {
      await flush();
      expect(sockets).toHaveLength(i + 1);
      sockets[i].emit('close', 1006, Buffer.from(''));
      await flush();
      await vi.advanceTimersByTimeAsync(1200);
    }
    await flush();

    expect(await settled).toBeInstanceOf(Error);
    expect(sockets).toHaveLength(3);
    expect(sb.sessions.has('s-attach-dead')).toBe(false);

    const errorWrite = queryMock.mock.calls.find(
      (call: Internal[]) =>
        typeof call[0] === 'string' && call[0].includes('sideband_error') && call[0].includes('sideband_connected'),
    ) as Internal[] | undefined;
    expect(errorWrite).toBeDefined();
    expect(errorWrite![1][0]).toContain('sideband attach failed after 3 attempts');
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'sideband:attach-failed',
      expect.objectContaining({
        sessionId: 's-attach-dead',
        liveSessionId: 'live_s-attach-dead',
        attempts: 3,
      }),
      's-attach-dead',
    );
  });

  it('abandons a timed-out socket so it cannot report a connection later', async () => {
    const settled = startAttach('s-attach-slow');
    await flush();

    // The socket never opens and never closes — the failure mode that used to
    // leave it CONNECTING in this.sessions, blocking the next attempt and able
    // to stamp sideband_connected = TRUE on an already-ended session.
    await vi.advanceTimersByTimeAsync(4000);
    await flush();

    expect(sockets[0].terminate).toHaveBeenCalled();
    expect(sockets[0].removeAllListeners).toHaveBeenCalled();
    expect(sb.sessions.has('s-attach-slow')).toBe(false);

    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(sockets).toHaveLength(2); // the retry got a fresh socket, not the dead one

    // Drain the remaining attempts so the promise settles inside the test.
    await vi.advanceTimersByTimeAsync(12_000);
    await flush();
    expect(await settled).toBeInstanceOf(Error);
    expect(
      queryMock.mock.calls.some(
        (call: Internal[]) => typeof call[0] === 'string' && call[0].includes('sideband_connected = TRUE'),
      ),
    ).toBe(false);
  });

  it('does not page the on-call or force-end the session when the opening attach is rejected', async () => {
    const failClosed = vi.spyOn(sb, 'failClosedUnmonitored').mockResolvedValue(undefined);
    const settled = startAttach('s-attach-401');
    await flush();

    // An HTTP upgrade rejection (rotated key, 404, 429) during the OPENING
    // attach. The route ends the session and tells the participant; a crisis
    // page about a "lost monitoring connection" would be false — nobody has
    // spoken in this session yet.
    const res = {
      statusCode: 429,
      on: (event: string, handler: (chunk?: Buffer) => void) => {
        if (event === 'end') handler();
      },
    };
    const failuresBefore = vendorHealthSnapshot().signals.sideband.consecutiveFailures;
    sockets[0].emit('unexpected-response', {}, res);
    await flush();
    sockets[0].emit('close', 1006, Buffer.from(''));
    await flush();

    expect(failClosed).not.toHaveBeenCalled();
    // Health strip (PRD S3): a refused upgrade counts against the vendor
    // connection, as an error class only.
    expect(vendorHealthSnapshot().signals.sideband.consecutiveFailures).toBe(failuresBefore + 1);

    await vi.advanceTimersByTimeAsync(12_000);
    await flush();
    expect(await settled).toBeInstanceOf(Error);
    failClosed.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Re-attach sweep
// ---------------------------------------------------------------------------

// ai-therapist-497: only what the session was minted with can run, and a
// process that did not mint it (restart, blue-green) enforces the same set.
describe('offered tools on the voice sideband', () => {
  const callDone = (callId: string, name: string, args = '{}') => ({
    type: 'response.event',
    delegation_id: 'dg_o',
    event: {
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: callId, name, arguments: args },
    },
  });
  const offeredOf = (n: number) => (executeToolMock.mock.calls[n][2] as { offeredTools?: Set<string> }).offeredTools;

  it('reads the stored tool list once per attachment and passes it with every call', async () => {
    const sessionId = 's-offer-1';
    await attach(sessionId);
    await fire(sessionId, callDone('o1', 'log_mood', '{"score":5}'));
    await flush();
    await fire(sessionId, callDone('o2', 'end_session'));
    await flush();
    expect(offered.getSessionOfferedToolNames).toHaveBeenCalledTimes(1);
    expect(offered.getSessionOfferedToolNames).toHaveBeenCalledWith(sessionId);
    expect(offeredOf(0)).toEqual(new Set(['find_worksheet', 'log_mood', 'escalate_to_human']));
    // end_session is registered but was not minted for this session: the
    // registry is told so (and refuses it; toolRegistry.service.test.ts).
    expect(executeToolMock.mock.calls[1][0]).toBe('end_session');
    expect(offeredOf(1)?.has('end_session')).toBe(false);
  });

  it('a session re-attached after a restart rebuilds the same set from the stored record', async () => {
    queryMock.mockImplementation((sql: string) =>
      Promise.resolve({
        rows: sql.includes('openai_live_session_id')
          ? [{ session_id: 's-offer-re', openai_live_session_id: 'live_re', ai_model: 'gpt-live-1' }]
          : [],
      }),
    );
    await sidebandManager.reattachActiveSessions('sk-standard');
    expect(sb.sessions.get('s-offer-re').offeredTools).toBeNull();

    await fire('s-offer-re', callDone('r1', 'log_mood', '{"score":5}'));
    await flush();
    expect(offered.getSessionOfferedToolNames).toHaveBeenCalledWith('s-offer-re');
    expect(offeredOf(0)).toEqual(new Set(['find_worksheet', 'log_mood', 'escalate_to_human']));
    expect(executeToolMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['there is no stored record', () => offered.getSessionOfferedToolNames.mockResolvedValue(null)],
    [
      'the stored record cannot be read',
      () => offered.getSessionOfferedToolNames.mockRejectedValue(new Error('db down')),
    ],
  ])('when %s the set is what would be minted now, and the record is read again next time', async (_w, arrange) => {
    const sessionId = 's-offer-fallback';
    arrange();
    await attach(sessionId);
    await fire(sessionId, callDone('f1', 'log_mood', '{"score":5}'));
    await flush();
    expect(offeredOf(0)).toEqual(new Set(['log_mood', 'end_session']));

    offered.getSessionOfferedToolNames.mockResolvedValue(['log_mood']);
    await fire(sessionId, callDone('f2', 'log_mood', '{"score":5}'));
    await flush();
    expect(offeredOf(1)).toEqual(new Set(['log_mood']));
  });

  it('when nothing can be established the registry is given no set at all (it refuses all but safety tools)', async () => {
    const sessionId = 's-offer-none';
    offered.getSessionOfferedToolNames.mockRejectedValue(new Error('db down'));
    offered.getEnabledToolDefinitions.mockRejectedValue(new Error('config down'));
    await attach(sessionId);
    await fire(sessionId, callDone('n1', 'log_mood', '{"score":5}'));
    await flush();
    expect(executeToolMock).toHaveBeenCalledTimes(1);
    expect(offeredOf(0)).toBeUndefined();
  });

  it('a recovery session (client-delegated, no tools) was offered nothing', async () => {
    const sessionId = 's-offer-recovery';
    await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
      model: MODEL,
      backendModel: BACKEND_MODEL,
      delegationMode: 'client',
    });
    await fire(sessionId, callDone('c1', 'log_mood', '{"score":5}'));
    await flush();
    expect(offered.getSessionOfferedToolNames).not.toHaveBeenCalled();
    expect(offeredOf(0)).toEqual(new Set());
  });

  it('unparseable arguments on a safety tool still reach the registry, flagged as a parse error', async () => {
    const sessionId = 's-offer-parse';
    const ws = await attach(sessionId);
    executeToolMock.mockResolvedValue({ success: true, message: 'alerted' });
    await fire(sessionId, callDone('p1', 'escalate_to_human', '{"urgency": "hi'));
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith(
      'escalate_to_human',
      {},
      expect.objectContaining({ sessionId, channel: 'realtime', argumentsParseError: expect.any(String) }),
    );
    expect(JSON.parse(sentEvents(ws)[0].item.output)).toEqual({ success: true, message: 'alerted' });
  });

  it("a safety tool's call does not wait for the stored tool list (the page is behind it)", async () => {
    const sessionId = 's-offer-safety';
    await attach(sessionId);
    // The stored list never answers.
    offered.getSessionOfferedToolNames.mockReturnValue(new Promise(() => {}));
    await fire(sessionId, callDone('s1', 'escalate_to_human', '{"reason":"r","urgency":"high"}'));
    await flush();
    expect(executeToolMock).toHaveBeenCalledWith(
      'escalate_to_human',
      { reason: 'r', urgency: 'high' },
      { sessionId, channel: 'realtime', offeredTools: new Set(['escalate_to_human']) },
    );
  });
});

describe('reattachActiveSessions', () => {
  it('re-attaches orphaned live sessions, skipping connected and non-live ones', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('openai_live_session_id')) {
        return Promise.resolve({
          rows: [
            { session_id: 's-orphan', openai_live_session_id: 'live_1', ai_model: 'gpt-live-1' },
            { session_id: 's-already', openai_live_session_id: 'live_2', ai_model: 'gpt-live-1' },
            { session_id: 's-realtime', openai_live_session_id: 'live_3', ai_model: 'gpt-realtime-2026' },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    await attach('s-already');

    const connectSpy = vi.spyOn(sb, 'connect');
    const { attempted } = await sidebandManager.reattachActiveSessions('sk-standard');

    expect(attempted).toBe(3);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledWith('s-orphan', 'live_1', 'sk-standard', {
      model: 'gpt-live-1',
      backendModel: 'gpt-5.6-terra',
      delegationMode: 'responses',
    });
    connectSpy.mockRestore();
  });

  it('re-attaches a recovery session (recovery_continuation marker) in client delegation mode', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('openai_live_session_id')) {
        return Promise.resolve({
          rows: [
            { session_id: 's-recovered', openai_live_session_id: 'live_r', ai_model: 'gpt-live-1', recovery: true },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });

    await sidebandManager.reattachActiveSessions('sk-standard');

    expect(queryMock.mock.calls[0][0]).toContain('recovery_continuation');
    expect(sidebandManager.getDelegationMode('s-recovered')).toBe('client');
  });

  it('continues past an individual re-attach failure', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('openai_live_session_id')) {
        return Promise.resolve({
          rows: [
            { session_id: 's-dead', openai_live_session_id: 'live_dead', ai_model: 'gpt-live-1' },
            { session_id: 's-alive', openai_live_session_id: 'live_ok', ai_model: 'gpt-live-1' },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    sb.endedSessions.add('s-dead'); // makes the first connect() throw

    const { attempted } = await sidebandManager.reattachActiveSessions('sk-standard');

    expect(attempted).toBe(2);
    expect(sb.sessions.has('s-alive')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Admin control surface
// ---------------------------------------------------------------------------

describe('admin control surface', () => {
  it('triggerTool pins the delegated tool_choice, nudges, and schedules a reset', async () => {
    const sessionId = 's-trigger';
    const ws = await attach(sessionId);

    await sidebandManager.triggerTool(sessionId, 'start_breathing_exercise', { duration_seconds: 90 });

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['session.update', 'session.instructions.append']);
    expect(events[0].session.delegation.type).toBe('responses');
    expect(events[0].session.delegation.responses.tool_choice).toEqual({
      type: 'function',
      name: 'start_breathing_exercise',
    });
    const nudge = events[1].content as string;
    expect(nudge).toMatch(/clinician overseeing this session asks you to use the start_breathing_exercise/i);
    expect(nudge).toContain('"duration_seconds":90');
    expect(sb.sessions.get(sessionId).toolChoiceReset).not.toBeNull();

    ws.send.mockClear();
    await vi.advanceTimersByTimeAsync(45_000);
    await flush();

    const reset = sentEvents(ws).find((e) => e.type === 'session.update');
    expect(reset!.session.delegation.type).toBe('responses');
    expect(reset!.session.delegation.responses.tool_choice).toBe('auto');
    expect(sb.sessions.get(sessionId).toolChoiceReset).toBeNull();
  });

  // ai-therapist-422: the result of a forced tool went back while tool_choice
  // still named the function, and the Live API answered "Responses handoff
  // incomplete." instead of continuing.
  it('releases the pin when the forced tool is called, before its result is returned', async () => {
    const sessionId = 's-trigger-release';
    const ws = await attach(sessionId);
    executeToolMock.mockResolvedValue({ results: [] });

    await sidebandManager.triggerTool(sessionId, 'retrieve_psychoeducation');
    ws.send.mockClear();

    await fire(sessionId, {
      type: 'response.event',
      delegation_id: 'item_forced',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'call_forced', name: 'retrieve_psychoeducation', arguments: '{}' },
      },
    });
    await flush();

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['session.update', 'response.item.create', 'response.create']);
    expect(events[0].session.delegation.responses.tool_choice).toBe('auto');
    expect(sb.sessions.get(sessionId).toolChoiceReset).toBeNull();
    expect(sb.sessions.get(sessionId).toolChoicePin).toBeNull();

    // The backstop timer was cancelled: no second restore 45 s later.
    ws.send.mockClear();
    await vi.advanceTimersByTimeAsync(45_000);
    await flush();
    expect(sentEvents(ws).filter((e) => e.type === 'session.update')).toEqual([]);
  });

  it('keeps the pin when a different tool is called first', async () => {
    const sessionId = 's-trigger-other';
    const ws = await attach(sessionId);
    executeToolMock.mockResolvedValue({ ok: true });

    await sidebandManager.triggerTool(sessionId, 'retrieve_psychoeducation');
    ws.send.mockClear();

    await fire(sessionId, {
      type: 'response.event',
      delegation_id: 'item_other',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'call_other', name: 'find_worksheet', arguments: '{}' },
      },
    });
    await flush();

    expect(sentEvents(ws).map((e) => e.type)).toEqual(['response.item.create', 'response.create']);
    expect(sb.sessions.get(sessionId).toolChoicePin).toBe('retrieve_psychoeducation');
  });

  it('triggerTool omits the args context when no args are given', async () => {
    const sessionId = 's-trigger-noargs';
    const ws = await attach(sessionId);

    await sidebandManager.triggerTool(sessionId, 'end_session');

    const nudge = sentEvents(ws).find((e) => e.type === 'session.instructions.append')!.content as string;
    expect(nudge).not.toMatch(/context for the tool arguments/);
  });

  it('interrupt() sends an advisory stop-speaking instruction', async () => {
    const sessionId = 's-interrupt';
    const ws = await attach(sessionId);

    await sidebandManager.interrupt(sessionId);

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual(['session.instructions.append']);
    expect(events[0].content).toMatch(/stop speaking immediately/i);
  });

  it('updateSession routes updates into the delegated backend config', async () => {
    const sessionId = 's-update';
    const ws = await attach(sessionId);

    await sidebandManager.updateSession(sessionId, { instructions: 'new clinical prompt' });

    const events = sentEvents(ws);
    expect(events[0].type).toBe('session.update');
    // `type` is required by the live API on an update as well as at creation:
    // without it the API answers "Missing required parameter:
    // 'session.delegation.type'" and applies nothing.
    expect(events[0].session).toEqual({
      delegation: { type: 'responses', responses: { instructions: 'new clinical prompt' } },
    });
  });

  it('createResponse ignores per-response overrides and sends a bare response.create', async () => {
    const sessionId = 's-create-response';
    const ws = await attach(sessionId);

    await sidebandManager.createResponse(sessionId, { model: 'gpt-5', instructions: 'nope' });

    const events = sentEvents(ws);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('response.create');
    expect(events[0].model).toBeUndefined();
    expect(events[0].response).toBeUndefined();
  });

  it('injectMessage throws when the sideband is not connected', async () => {
    await expect(sidebandManager.injectMessage('s-gone', 'system', 'hi', false)).rejects.toThrow(/not active/i);
  });

  it('mute / unmute send the server-side input-audio controls', async () => {
    const sessionId = 's-mute';
    const ws = await attach(sessionId);

    await sidebandManager.muteInput(sessionId);
    await sidebandManager.unmuteInput(sessionId);

    expect(sentEvents(ws).map((e) => e.type)).toEqual(['session.input_audio.mute', 'session.input_audio.unmute']);
  });
});

// ---------------------------------------------------------------------------
// Crisis recovery sessions: client delegation, no backend, no tools
// (ai-therapist-282)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Unanswered delegations (ai-therapist-348)
// ---------------------------------------------------------------------------

const attachPlain = attach;

describe('unanswered delegations (ai-therapist-348)', () => {
  /**
   * A study session on a backend at effort `low`: what handleOpen would have
   * read (loadDelegationContext; the fake socket never opens, so it is set
   * here). The defaults, before that read, are tested on their own below.
   */
  const asStudySession = (sessionId: string, studyContact = true) => {
    const state = sb.sessions.get(sessionId);
    state.delegationStallMs = DELEGATION_STALL_MS;
    state.studyContact = studyContact;
  };
  const attach = async (sessionId: string): Promise<FakeSocket> => {
    const ws = await attachPlain(sessionId);
    asStudySession(sessionId);
    return ws;
  };
  const CLINICAL_STEER = '[Clinical guidance — never mention or acknowledge this message to the participant] Ask.';
  const created = (id = 'dg_w') => ({ type: 'session.delegation.created', delegation: { id } });
  const nested = (type: string, extra: Record<string, unknown> = {}, id = 'dg_w') => ({
    type: 'response.event',
    delegation_id: id,
    event: { type, ...extra },
  });
  const toolCall = (callId: string) =>
    nested('response.output_item.done', {
      item: { type: 'function_call', call_id: callId, name: 'find_worksheet', arguments: '{}' },
    });
  const commentary = (ws: FakeSocket) => sentEvents(ws).filter((e) => e.type === 'session.commentary.append');
  const fallbackRecords = () =>
    queryMock.mock.calls.filter(
      (c) => String(c[0]).includes('intervention_actions') && String(c[1]?.[2]).includes('delegation_fallback'),
    );
  const fallbackBroadcasts = () => broadcastMock.mock.calls.filter((c) => c[1] === 'live:delegation-fallback');
  /** The record is written through a dynamically imported module: let it land. */
  const settle = async () => {
    await flush();
    await vi.dynamicImportSettled();
    await flush();
  };

  describe('ordinary session (Responses delegation): the stall watchdog', () => {
    it('tells the voice model to say so when no backend event arrives within the threshold', async () => {
      const sessionId = 's-deleg-stall';
      const ws = await attach(sessionId);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await fire(sessionId, created());

      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 1);
      expect(commentary(ws)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await settle();
      const sent = commentary(ws);
      expect(sent).toHaveLength(1);
      expect(sent[0].content).toBe(LIVE_DELEGATION_STALLED_COMMENTARY);
      expect(sent[0].content).toMatch(/research team/);
      expect(sent[0].content).toMatch(/consent form/);
      // "Non-null IDs are not accepted with Responses delegation."
      expect(sent[0].delegation_id).toBeNull();

      const line = warnSpy.mock.calls.find((c) => c[0] === '[Live] delegation fallback');
      expect(JSON.parse(String(line![1]))).toMatchObject({
        delegationId: 'dg_w',
        reason: 'no_response',
        afterMs: DELEGATION_STALL_MS,
        delegationMode: 'responses',
        delivered: true,
      });
      expect(fallbackBroadcasts()).toHaveLength(1);
      expect(fallbackBroadcasts()[0][2]).toMatchObject({ sessionId, delegationId: 'dg_w', reason: 'no_response' });
      expect(fallbackRecords()).toHaveLength(1);
      expect(fallbackRecords()[0][1][1]).toBe('external_api_called');
      warnSpy.mockRestore();
    });

    it('never fires after the delegation completed', async () => {
      const sessionId = 's-deleg-done';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(1_000);
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, nested('response.output_text.delta', { delta: 'You can leave at any time.' }));
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_w', usage: {} } }));

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
      expect(fallbackRecords()).toHaveLength(0);
    });

    it('measures quiet time, not total time: every backend event restarts it', async () => {
      const sessionId = 's-deleg-slow';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      // A slow answer that keeps streaming for 30 s is not a stall.
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(5_000);
        await fire(sessionId, nested('response.output_text.delta', { delta: 'more ' }));
      }
      expect(commentary(ws)).toHaveLength(0);

      // ...but a backend that started and then went quiet is one.
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
      expect(fallbackBroadcasts()[0][2]).toMatchObject({ reason: 'backend_stalled' });
    });

    it('keeps watching through a tool call: the continuation response is still owed', async () => {
      const sessionId = 's-deleg-tool';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, toolCall('call_w'));
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_tool', usage: {} } }));
      await flush();
      expect(sentEvents(ws).map((e) => e.type)).toContain('response.create');

      // The continuation never starts.
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
    });

    it('is satisfied when the continuation after a tool call completes', async () => {
      const sessionId = 's-deleg-tool-ok';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, toolCall('call_x'));
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_tool_1', usage: {} } }));
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_tool_2', usage: {} } }));

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
    });

    it('is paused while a tool of ours is running, up to that tool’s own timeout', async () => {
      const sessionId = 's-deleg-tool-slow';
      const ws = await attach(sessionId);
      let finishTool!: (value: unknown) => void;
      executeToolMock.mockReturnValue(
        new Promise((resolve) => {
          finishTool = resolve;
        }),
      );
      await fire(sessionId, created());
      void fire(sessionId, toolCall('call_slow'));
      await settle();

      // Past one quiet period, inside the tool's bound (find_worksheet: 10 s + grace).
      await vi.advanceTimersByTimeAsync(toolTimeoutMs('find_worksheet') + TOOL_PAUSE_GRACE_MS - 1_000);
      await settle();
      expect(commentary(ws)).toHaveLength(0);

      // The result goes back; only now does the backend's quiet period run.
      finishTool({ ok: true });
      await settle();
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 1);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
    });

    it('is paused through a second slow tool in the same delegation', async () => {
      const sessionId = 's-deleg-two-tools';
      const ws = await attach(sessionId);
      const finish: Array<(value: unknown) => void> = [];
      executeToolMock.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
      await fire(sessionId, created());
      void fire(sessionId, toolCall('call_one'));
      await settle();
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS + 1_000);
      finish[0]({ ok: true });
      await settle();
      await fire(sessionId, nested('response.created'));
      void fire(sessionId, toolCall('call_two'));
      await settle();
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS + 2_000);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
    });

    it('stops pausing for a tool call that is stuck past its timeout plus the grace (ai-therapist-364)', async () => {
      // The registry's own timeout answers a hung handler; this is the
      // backstop for a call stuck around it (here the mock never settles).
      const sessionId = 's-deleg-tool-stuck';
      const ws = await attach(sessionId);
      executeToolMock.mockReturnValue(new Promise(() => {}));
      await fire(sessionId, created());
      void fire(sessionId, toolCall('call_stuck'));
      await settle();
      const bound = toolTimeoutMs('find_worksheet') + TOOL_PAUSE_GRACE_MS;
      // The first check (12 s) is inside the bound and pauses; the next (24 s) is past it.
      await vi.advanceTimersByTimeAsync(2 * DELEGATION_STALL_MS - 1);
      await settle();
      expect(bound).toBeGreaterThan(DELEGATION_STALL_MS);
      expect(bound).toBeLessThan(2 * DELEGATION_STALL_MS);
      expect(commentary(ws)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
      expect(fallbackBroadcasts()[0][2]).toMatchObject({ delegationId: 'dg_w', reason: 'backend_stalled' });
    });

    it('a tool that times out goes back to the model as one clean error, and the watch resumes', async () => {
      const sessionId = 's-deleg-tool-timeout';
      const ws = await attach(sessionId);
      executeToolMock.mockRejectedValue(new ToolTimeoutError('find_worksheet', 10_000));
      await fire(sessionId, created());
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, toolCall('call_to'));
      await settle();
      const results = sentEvents(ws).filter((e) => e.type === 'response.item.create');
      expect(results).toHaveLength(1);
      const output = JSON.parse(results[0].item.output);
      expect(output).toEqual({ success: false, error: toolTimeoutMessage('find_worksheet') });
      expect(sentEvents(ws).filter((e) => e.type === 'response.create')).toHaveLength(1);
      // Recorded as a failed call that timed out.
      const logged = insertMessagesBatchMock.mock.calls
        .map((c) => c[0][0])
        .find((row: Internal) => row.message_type === 'tool_response');
      expect(logged.metadata).toMatchObject({ status: 'failed', timed_out: true });
      const admin = broadcastMock.mock.calls.find((c) => c[1] === 'sideband:tool-call' && c[2].status === 'failed');
      expect(admin![2]).toMatchObject({ timedOut: true });
      // The continuation gets a full quiet period from the error result.
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 1);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
    });

    it('stands down when a clinical steer went out since the delegation started', async () => {
      for (const send of ['tryInject', 'injectMessage'] as const) {
        const sessionId = `s-deleg-steered-${send}`;
        const ws = await attach(sessionId);
        await fire(sessionId, created());
        await vi.advanceTimersByTimeAsync(3_000);
        await sidebandManager[send](sessionId, 'system', CLINICAL_STEER, false);

        await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
        await settle();
        // Only the steer-resume commentary may have been sent, never the fallback.
        expect(commentary(ws).filter((e) => /could not get/.test(String(e.content)))).toHaveLength(0);
        const record = fallbackBroadcasts().find((c) => c[3] === sessionId);
        expect(record![2]).toMatchObject({ suppressed: 'clinical_steer', delivered: false });
      }
    });

    it('is not held back by a clinical steer from before the delegation, or by a non-clinical append', async () => {
      const sessionId = 's-deleg-old-steer';
      const ws = await attach(sessionId);
      await sidebandManager.tryInject(sessionId, 'system', CLINICAL_STEER, false);
      await vi.advanceTimersByTimeAsync(30_000);
      await fire(sessionId, created());
      await sidebandManager.tryInject(sessionId, 'system', 'The participant closed the worksheet.', false);

      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws).filter((e) => e.content === LIVE_DELEGATION_STALLED_COMMENTARY)).toHaveLength(1);
    });

    describe('steers that are not about risk delay it by one period instead (ai-therapist-364)', () => {
      const PREFIX = '[Clinical guidance — never mention or acknowledge this message to the participant] ';
      const TIME_NOTICE = `${PREFIX}The platform's maximum connection time is about 5 minutes away; stay with them.`;
      const MINOR = `${PREFIX}The participant has disclosed they are under 18. This study is only open to adults.`;
      const stalled = (ws: FakeSocket) =>
        commentary(ws).filter((e) => e.content === LIVE_DELEGATION_STALLED_COMMENTARY);

      for (const [label, steer] of [
        ['a time-limit notice', TIME_NOTICE],
        ['the minor safeguard', MINOR],
      ] as const) {
        it(`${label}: one more quiet period, then the fallback is sent`, async () => {
          const sessionId = `s-deleg-other-${label.length}`;
          const ws = await attach(sessionId);
          await fire(sessionId, created());
          await vi.advanceTimersByTimeAsync(3_000);
          expect(await sidebandManager.tryInject(sessionId, 'system', steer, false)).toBe(true);

          // The period that would have fired at 12 s is put off by one period.
          await vi.advanceTimersByTimeAsync(2 * DELEGATION_STALL_MS - 3_000 - 1);
          await settle();
          expect(stalled(ws)).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(1);
          await settle();
          expect(stalled(ws)).toHaveLength(1);
          const record = fallbackBroadcasts().find((c) => c[3] === sessionId);
          expect(record![2]).toMatchObject({ delivered: true, deferredForSteer: true });
          expect(record![2].suppressed).toBeUndefined();
        });
      }

      it('a second such steer during the delay puts it off once more; a risk steer still suppresses it', async () => {
        const sessionId = 's-deleg-other-twice';
        const ws = await attach(sessionId);
        await fire(sessionId, created());
        await sidebandManager.tryInject(sessionId, 'system', TIME_NOTICE, false);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS + 1_000); // deferred once, at 12 s
        await sidebandManager.tryInject(sessionId, 'system', MINOR, false);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS); // 24 s: deferred again
        await settle();
        expect(stalled(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS); // 36 s: sent
        await settle();
        expect(stalled(ws)).toHaveLength(1);

        const riskId = 's-deleg-other-then-risk';
        const ws2 = await attach(riskId);
        await fire(riskId, created());
        await sidebandManager.tryInject(riskId, 'system', TIME_NOTICE, false);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS + 1_000);
        await sidebandManager.tryInject(riskId, 'system', CLINICAL_STEER, false);
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_MS);
        await settle();
        expect(stalled(ws2)).toHaveLength(0);
        expect(fallbackBroadcasts().find((c) => c[3] === riskId)![2]).toMatchObject({ suppressed: 'clinical_steer' });
      });

      it('a risk steer that could not be sent does not hold the fallback back', async () => {
        const sessionId = 's-deleg-steer-failed';
        const ws = await attach(sessionId);
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await fire(sessionId, created());
        ws.send.mockImplementationOnce(() => {
          throw new Error('socket write failed');
        });
        expect(await sidebandManager.tryInject(sessionId, 'system', CLINICAL_STEER, false)).toBe(false);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
        await settle();
        expect(stalled(ws)).toHaveLength(1);
        errSpy.mockRestore();
      });
    });

    it('waits for a talking participant for at most the ceiling, then settles and records it, sending nothing (PR #80 review)', async () => {
      const sessionId = 's-deleg-talking-ceiling';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 100);
      // They talk without a 1.5 s pause from just before the period ends.
      const talk = async (ms: number) => {
        for (let t = 0; t < ms; t += 500) {
          await fire(sessionId, userDelta(' and', 30_000 + t));
          await vi.advanceTimersByTimeAsync(500);
        }
      };
      await talk(DELEGATION_QUIET_CEILING_MS - 500);
      await settle();
      expect(fallbackBroadcasts()).toHaveLength(0);
      await talk(1_500);
      await settle();
      // Settled and recorded (the voice metrics count it), but not spoken:
      // commentary would make the model talk over them.
      expect(commentary(ws)).toHaveLength(0);
      expect(fallbackBroadcasts()).toHaveLength(1);
      expect(fallbackBroadcasts()[0][2]).toMatchObject({
        delivered: false,
        suppressed: 'participant_talking',
        delegationId: 'dg_w',
      });
      expect(fallbackBroadcasts()[0][2].participantTalkingMs).toBeGreaterThanOrEqual(DELEGATION_QUIET_CEILING_MS);
      expect(fallbackRecords()).toHaveLength(1);
      expect(JSON.parse(String((fallbackRecords()[0][1] as unknown[])[2]))).toMatchObject({
        event: 'delegation_fallback',
        suppressed: 'participant_talking',
      });
      // Settled: nothing more, however long they go on or once they stop.
      await talk(10_000);
      await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
      expect(fallbackBroadcasts()).toHaveLength(1);
    });

    it('records the fallback with a field that sets it apart from vendor terminations (origin)', async () => {
      const sessionId = 's-deleg-origin';
      await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      const [, params] = fallbackRecords()[0];
      expect(params[1]).toBe('external_api_called');
      expect(JSON.parse(params[2])).toMatchObject({ event: 'delegation_fallback', origin: 'sideband_watchdog' });
    });

    it('never talks over a participant who is speaking: it waits until they stop', async () => {
      const sessionId = 's-deleg-talking';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 200);
      // They are mid-sentence when the period runs out, and keep going for 3 s.
      for (let i = 0; i < 7; i++) {
        await fire(sessionId, userDelta(' still talking', 20_000 + i * 500));
        await vi.advanceTimersByTimeAsync(500);
        expect(commentary(ws)).toHaveLength(0);
      }
      // Quiet for 1.5 s: now it is said.
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
    });

    it('drops a deferred fallback when the backend answers while the participant is speaking', async () => {
      const sessionId = 's-deleg-talking-answered';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 200);
      await fire(sessionId, userDelta(' wait', 20_000));
      await vi.advanceTimersByTimeAsync(400);
      await fire(sessionId, nested('response.created'));
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_late', usage: {} } }));

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
    });

    it('puts safety first in its wording, and names nobody outside a study session', async () => {
      for (const text of [LIVE_DELEGATION_STALLED_COMMENTARY, LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL]) {
        expect(text).toMatch(/thoughts of suicide or self-harm, do not say you could not get an answer: respond/);
        expect(text).toMatch(/Only if they asked a factual question/);
        expect(text.length).toBeLessThanOrEqual(1600);
      }
      expect(LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL).not.toMatch(/research team|consent form|study/);

      const sessionId = 's-deleg-neutral';
      const ws = await attachPlain(sessionId);
      asStudySession(sessionId, false);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)[0].content).toBe(LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL);
    });

    it('before the session context is read: the longer quiet period and the wording that names nobody', async () => {
      const sessionId = 's-deleg-defaults';
      const ws = await attachPlain(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_UNKNOWN_MS - 1);
      expect(commentary(ws)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(commentary(ws)[0].content).toBe(LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL);
    });

    it('reads the quiet period from the reasoning effort and the wording from the session, when the socket opens', async () => {
      const open = async (sessionId: string, effort: unknown, deploymentMode: unknown, isDemo: boolean | null) => {
        await attachPlain(sessionId);
        getSystemConfigMock.mockResolvedValue({
          features: {},
          live_backend_reasoning_effort: effort,
          deployment_mode: deploymentMode,
        });
        queryMock.mockImplementation((sql: string) =>
          Promise.resolve({ rows: sql.includes('SELECT is_demo') && isDemo !== null ? [{ is_demo: isDemo }] : [] }),
        );
        await sb.handleOpen(sessionId, `live_${sessionId}`);
        const { delegationStallMs, studyContact } = sb.sessions.get(sessionId);
        return { delegationStallMs, studyContact };
      };
      expect(await open('s-ctx-low', 'low', { mode: 'research' }, false)).toEqual({
        delegationStallMs: 12_000,
        studyContact: true,
      });
      expect(await open('s-ctx-high', 'high', undefined, false)).toEqual({
        delegationStallMs: 30_000,
        studyContact: true,
      });
      expect(await open('s-ctx-unset', undefined, { mode: 'research' }, true)).toEqual({
        delegationStallMs: 20_000,
        studyContact: false,
      });
      expect((await open('s-ctx-clinical', 'max', { mode: 'clinical' }, false)).studyContact).toBe(false);
      expect((await open('s-ctx-no-row', 'low', { mode: 'research' }, null)).studyContact).toBe(false);
    });

    describe('across a sideband reconnect (driven through the socket close, ai-therapist-364)', () => {
      const RECONNECT_DELAY_MS = 2_000; // SidebandManager.reconnectDelayMs, first attempt
      /** The handler the manager registered on a fake socket for one ws event. */
      const listener = (ws: FakeSocket, name: string) =>
        ws.on.mock.calls.find((c: unknown[]) => c[0] === name)![1] as (...args: unknown[]) => unknown;
      /** Make the session read as active (handleClose) and as a low-effort study session (handleOpen). */
      const activeStudySession = () => {
        getSystemConfigMock.mockResolvedValue({ features: {}, live_backend_reasoning_effort: 'low' });
        queryMock.mockImplementation((sql: string) => {
          if (sql.includes('SELECT status')) return Promise.resolve({ rows: [{ status: 'active' }] });
          if (sql.includes('SELECT is_demo')) return Promise.resolve({ rows: [{ is_demo: false }] });
          return Promise.resolve({ rows: [] });
        });
      };
      /** Drop the socket, let the manager reconnect, and open the new one `openAfterMs` after the reconnect. */
      const dropAndRejoin = async (sessionId: string, ws: FakeSocket, openAfterMs = 0): Promise<FakeSocket> => {
        const ctorCalls = vi.mocked(WebSocketCtor).mock.results.length;
        await listener(ws, 'close')(1006, Buffer.from('dropped'));
        await settle();
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
        await settle();
        const next = vi.mocked(WebSocketCtor).mock.results[ctorCalls].value as FakeSocket;
        expect(next).not.toBe(ws);
        await vi.advanceTimersByTimeAsync(openAfterMs);
        await listener(next, 'open')();
        await settle();
        next.send.mockClear();
        return next;
      };

      it('keeps watching an unfinished delegation, and answers none twice', async () => {
        const sessionId = 's-deleg-reconnect';
        activeStudySession();
        const first = await attach(sessionId);
        await fire(sessionId, created('dg_open'));
        await fire(sessionId, created('dg_done'));
        await fire(sessionId, nested('response.completed', { response: { id: 'resp_done', usage: {} } }, 'dg_done'));

        const ws = await dropAndRejoin(sessionId, first);
        // The replay of an answered delegation must not arm it again.
        await fire(sessionId, created('dg_done'));
        // Carried watches are re-armed when the new state is built, before
        // the open has read the effort: the default period applies.
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_UNKNOWN_MS);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
        expect(fallbackBroadcasts()).toHaveLength(1);
        expect(fallbackBroadcasts()[0][2]).toMatchObject({ delegationId: 'dg_open' });
        // ...and a replay of the open one does not answer it twice.
        await fire(sessionId, created('dg_open'));
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_UNKNOWN_MS);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
      });

      it('a fallback for a carried delegation stands the gap watch down: the model is told once', async () => {
        const sessionId = 's-gap-carried-first';
        activeStudySession();
        const first = await attach(sessionId);
        await fire(sessionId, created('dg_open'));
        // Opens 10 s after the reconnect: the carried watch (20 s from the
        // reconnect) fires before the gap watch (12 s from the open).
        const ws = await dropAndRejoin(sessionId, first, 10_000);
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_UNKNOWN_MS);
        await settle();
        expect(commentary(ws).map((e) => e.content)).toEqual([LIVE_DELEGATION_STALLED_COMMENTARY]);
        expect(fallbackBroadcasts()).toHaveLength(1);
      });

      it('a short gap is covered by the replay: no gap watch', async () => {
        const sessionId = 's-gap-short';
        activeStudySession();
        const ws = await dropAndRejoin(sessionId, await attach(sessionId));
        expect(sb.sessions.get(sessionId).delegationWatches.size).toBe(0);
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_MS);
        await settle();
        expect(commentary(ws)).toHaveLength(0);
      });

      it('a longer gap arms one watch with no delegation id, which says the conditional line once', async () => {
        const sessionId = 's-gap-long';
        activeStudySession();
        const ws = await dropAndRejoin(sessionId, await attach(sessionId), SIDEBAND_REPLAY_COVERED_MS);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 1);
        await settle();
        expect(commentary(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        const sent = commentary(ws);
        expect(sent).toHaveLength(1);
        expect(sent[0].content).toBe(LIVE_DELEGATION_GAP_COMMENTARY);
        expect(sent[0].delegation_id).toBeNull();
        expect(fallbackBroadcasts()[0][2]).toMatchObject({ delegationId: null, reason: 'reconnect_gap' });
        await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
      });

      it('the gap watch stands down when the voice model delegates again, or a risk steer goes out', async () => {
        activeStudySession();
        const a = await dropAndRejoin('s-gap-new', await attach('s-gap-new'), SIDEBAND_REPLAY_COVERED_MS);
        await fire('s-gap-new', created('dg_after'));
        await fire(
          's-gap-new',
          nested('response.completed', { response: { id: 'resp_after', usage: {} } }, 'dg_after'),
        );
        const b = await dropAndRejoin('s-gap-steer', await attach('s-gap-steer'), SIDEBAND_REPLAY_COVERED_MS);
        await sidebandManager.tryInject('s-gap-steer', 'system', CLINICAL_STEER, false);
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_MS);
        await settle();
        const gapLine = (ws: FakeSocket) => commentary(ws).filter((e) => e.content === LIVE_DELEGATION_GAP_COMMENTARY);
        expect(gapLine(a)).toHaveLength(0);
        expect(gapLine(b)).toHaveLength(0);
        expect(fallbackBroadcasts().find((c) => c[3] === 's-gap-steer')![2]).toMatchObject({
          suppressed: 'clinical_steer',
        });
      });

      it('the gap line is conditional as a whole', () => {
        for (const text of [LIVE_DELEGATION_GAP_COMMENTARY, LIVE_DELEGATION_GAP_COMMENTARY_NEUTRAL]) {
          expect(text.startsWith('Only if you told the participant you were checking or looking something up')).toBe(
            true,
          );
          expect(text.endsWith('If you were not waiting on a lookup, ignore this entirely and carry on.')).toBe(true);
        }
      });

      it('is not armed when a risk steer went out in the quiet period before the reconnect (PR #80 review)', async () => {
        const sessionId = 's-gap-recent-steer';
        activeStudySession();
        const first = await attach(sessionId);
        await sidebandManager.tryInject(sessionId, 'system', CLINICAL_STEER, false);
        const warn = vi.spyOn(console, 'warn');
        const ws = await dropAndRejoin(sessionId, first, SIDEBAND_REPLAY_COVERED_MS);
        expect(sb.sessions.get(sessionId).delegationWatches.has('\u0000reconnect_gap')).toBe(false);
        expect(
          warn.mock.calls.some(
            (c) => String(c[0]).includes('reconnect-gap watch not armed') && String(c[1]).includes('recent_risk_steer'),
          ),
        ).toBe(true);
        await vi.advanceTimersByTimeAsync(5 * DELEGATION_STALL_MS);
        await settle();
        expect(commentary(ws)).toHaveLength(0);
        expect(fallbackBroadcasts()).toHaveLength(0);
      });

      it('an older risk steer does not stop it being armed', async () => {
        const sessionId = 's-gap-old-steer';
        activeStudySession();
        const first = await attach(sessionId);
        await sidebandManager.tryInject(sessionId, 'system', CLINICAL_STEER, false);
        await vi.advanceTimersByTimeAsync(2 * DELEGATION_STALL_UNKNOWN_MS);
        const ws = await dropAndRejoin(sessionId, first, SIDEBAND_REPLAY_COVERED_MS);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
        await settle();
        expect(commentary(ws).map((e) => e.content)).toEqual([LIVE_DELEGATION_GAP_COMMENTARY]);
      });

      it('is not armed while the session is crisis-flagged high, and is armed at medium (PR #80 review)', async () => {
        getSystemConfigMock.mockResolvedValue({ features: {}, live_backend_reasoning_effort: 'low' });
        queryMock.mockImplementation((sql: string, params?: unknown[]) => {
          if (sql.includes('SELECT status')) return Promise.resolve({ rows: [{ status: 'active' }] });
          if (sql.includes('SELECT is_demo')) return Promise.resolve({ rows: [{ is_demo: false }] });
          if (sql.includes('SELECT crisis_flagged')) {
            const high = params?.[0] === 's-gap-crisis-high';
            return Promise.resolve({
              rows: [{ crisis_flagged: true, crisis_severity: high ? 'high' : 'medium' }],
            });
          }
          return Promise.resolve({ rows: [] });
        });
        const warn = vi.spyOn(console, 'warn');
        const high = await dropAndRejoin(
          's-gap-crisis-high',
          await attach('s-gap-crisis-high'),
          SIDEBAND_REPLAY_COVERED_MS,
        );
        const medium = await dropAndRejoin(
          's-gap-crisis-med',
          await attach('s-gap-crisis-med'),
          SIDEBAND_REPLAY_COVERED_MS,
        );
        expect(warn.mock.calls.some((c) => String(c[1]).includes('crisis_flagged_high'))).toBe(true);
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
        await settle();
        expect(commentary(high)).toHaveLength(0);
        expect(commentary(medium).map((e) => e.content)).toEqual([LIVE_DELEGATION_GAP_COMMENTARY]);
      });

      it('adopts a delegation created during the gap from its first backend event, and watches it', async () => {
        const sessionId = 's-gap-adopt';
        activeStudySession();
        const ws = await dropAndRejoin(sessionId, await attach(sessionId), SIDEBAND_REPLAY_COVERED_MS);
        // Never seen created: its backend is still streaming, then stalls.
        await fire(sessionId, nested('response.created', {}, 'dg_gap'));
        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
        await settle();
        const sent = commentary(ws);
        expect(sent.map((e) => e.content)).toEqual([LIVE_DELEGATION_STALLED_COMMENTARY]);
        expect(fallbackBroadcasts()[0][2]).toMatchObject({ delegationId: 'dg_gap', reason: 'backend_stalled' });
      });

      it('a gap watch is armed after a post-deploy reattach (gap unknown), never on the opening attach', async () => {
        activeStudySession();
        const reattached = await attach('s-gap-reattach');
        await sb.handleOpen('s-gap-reattach', 'live_s-gap-reattach');
        expect(sb.sessions.get('s-gap-reattach').delegationWatches.size).toBe(1);

        const opening = (await sidebandManager.connect('s-gap-opening', 'live_s-gap-opening', 'sk-test', {
          model: MODEL,
          backendModel: BACKEND_MODEL,
          initialAttach: true,
        })) as unknown as FakeSocket;
        await sb.handleOpen('s-gap-opening', 'live_s-gap-opening');
        expect(sb.sessions.get('s-gap-opening').delegationWatches.size).toBe(0);
        // Nor does the opening attach adopt an unknown id.
        await fire('s-gap-opening', nested('response.created', {}, 'dg_unknown'));
        expect(sb.sessions.get('s-gap-opening').delegationWatches.size).toBe(0);

        await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
        await settle();
        expect(commentary(reattached).map((e) => e.content)).toEqual([LIVE_DELEGATION_GAP_COMMENTARY]);
        expect(commentary(opening)).toHaveLength(0);
      });
    });

    it('gives the continuation a full quiet period from when our tool result goes back', async () => {
      const sessionId = 's-deleg-tool-late';
      const ws = await attach(sessionId);
      let finishTool!: (value: unknown) => void;
      executeToolMock.mockReturnValue(
        new Promise((resolve) => {
          finishTool = resolve;
        }),
      );
      await fire(sessionId, created());
      await fire(sessionId, nested('response.created'));
      void fire(sessionId, toolCall('call_late'));
      await settle();
      await fire(sessionId, nested('response.completed', { response: { id: 'resp_late_1', usage: {} } }));

      // The tool takes almost the whole period, then its result goes back.
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 1_000);
      finishTool({ ok: true });
      await settle();
      expect(sentEvents(ws).map((e) => e.type)).toContain('response.create');

      // The backend has had 2 s with the result: that is not a stall.
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(commentary(ws)).toHaveLength(0);

      // ...and a continuation that never starts is still caught, 12 s after the result.
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS - 2_000);
      await settle();
      expect(commentary(ws)).toHaveLength(1);
    });

    it('never fires after the session closed', async () => {
      const sessionId = 's-deleg-closed';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await fire(sessionId, { type: 'session.closed', reason: 'close_requested', usage: { seconds: 5 } });
      ws.send.mockClear();

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(sentEvents(ws)).toHaveLength(0);
      expect(fallbackRecords()).toHaveLength(0);
    });

    it('never fires after the sideband is disconnected', async () => {
      const sessionId = 's-deleg-disconnected';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      const watch = sb.sessions.get(sessionId).delegationWatches.get('dg_w');
      expect(watch.timer).not.toBeNull();
      const disconnected = sidebandManager.disconnect(sessionId, { graceMs: 0 });

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await disconnected;
      await settle();
      // The timer itself is gone, not merely guarded against when it fires.
      expect(watch.timer).toBeNull();
      expect(commentary(ws)).toHaveLength(0);
      expect(fallbackRecords()).toHaveLength(0);
    });

    it('sends nothing when the socket is no longer open', async () => {
      const sessionId = 's-deleg-socket-gone';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      ws.readyState = 3; // CLOSED

      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(0);
      expect(fallbackRecords()).toHaveLength(0);
    });

    it('fires once per delegation, and a replayed created event does not re-arm it', async () => {
      const sessionId = 's-deleg-once';
      const ws = await attach(sessionId);
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      await fire(sessionId, created());
      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(1);

      // A different delegation is watched on its own.
      await fire(sessionId, created('dg_second'));
      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws)).toHaveLength(2);
    });

    it('still records the stall when the commentary cannot be sent', async () => {
      const sessionId = 's-deleg-send-fails';
      const ws = await attach(sessionId);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await fire(sessionId, created());
      ws.send.mockImplementation(() => {
        throw new Error('socket write failed');
      });

      await vi.advanceTimersByTimeAsync(DELEGATION_STALL_MS);
      await settle();
      expect(fallbackBroadcasts()[0][2]).toMatchObject({ delivered: false });
      expect(fallbackRecords()).toHaveLength(1);
      errSpy.mockRestore();
    });
  });

  describe('recovery session (client delegation): the sideband is the backend', () => {
    async function attachClientDelegated(sessionId: string): Promise<FakeSocket> {
      const ws = await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
        model: MODEL,
        backendModel: BACKEND_MODEL,
        delegationMode: 'client',
      });
      asStudySession(sessionId);
      return ws as unknown as FakeSocket;
    }

    it('never tells a participant who is talking about their safety that it cannot answer', () => {
      for (const text of [LIVE_RECOVERY_NO_LOOKUP_COMMENTARY, LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL]) {
        expect(text).toContain(
          'If they were talking about how they feel, their safety, or thoughts of suicide or self-harm, do not say ' +
            'you cannot answer: respond to them directly and warmly now, as your instructions say.',
        );
        expect(text).toContain('Only if they asked a factual question you cannot answer');
        expect(text).toMatch(/Either way, stay with them\.$/);
        expect(text.length).toBeLessThanOrEqual(1600);
      }
      // The approved study wording, whole.
      expect(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY).toBe(
        'You cannot look anything up on this call, so do not say you are checking or looking into it. If they were ' +
          'talking about how they feel, their safety, or thoughts of suicide or self-harm, do not say you cannot ' +
          'answer: respond to them directly and warmly now, as your instructions say. Only if they asked a factual ' +
          'question you cannot answer, such as about the study, their data, privacy or leaving the study, say ' +
          'plainly that you cannot answer that on this call, that the research team can, and that the ' +
          "team's contact details are on their consent form. Either way, stay with them.",
      );
      expect(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL).not.toMatch(/research team|consent form|study/);
    });

    it('names nobody outside a study session (demo, sandbox, clinical deployment)', async () => {
      const sessionId = 's-rec-deleg-neutral';
      const ws = await attachClientDelegated(sessionId);
      asStudySession(sessionId, false);
      await fire(sessionId, created('item_rec_n'));
      await settle();
      expect(commentary(ws)[0].content).toBe(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL);
    });

    it('waits for a participant who is still speaking, then answers', async () => {
      const sessionId = 's-rec-deleg-talking';
      const ws = await attachClientDelegated(sessionId);
      await fire(sessionId, userDelta(' what happens to my', 1_000));
      await fire(sessionId, created('item_rec_t'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(commentary(ws)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(commentary(ws).map((e) => e.delegation_id)).toEqual(['item_rec_t']);
    });

    describe('a sideband that rejoins a recovery session (reconnect, post-deploy reattach)', () => {
      const open = async (sessionId: string, opts: Record<string, unknown>): Promise<FakeSocket> => {
        const ws = (await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
          model: MODEL,
          backendModel: BACKEND_MODEL,
          ...opts,
        })) as unknown as FakeSocket;
        queryMock.mockImplementation((sql: string) =>
          Promise.resolve({ rows: sql.includes('SELECT is_demo') ? [{ is_demo: false }] : [] }),
        );
        await sb.handleOpen(sessionId, `live_${sessionId}`);
        ws.send.mockClear();
        return ws;
      };

      it('sends the general answer once, with no delegation id: one may have been created while it was away', async () => {
        const sessionId = 's-rec-gap';
        const ws = await open(sessionId, { delegationMode: 'client' });
        await vi.advanceTimersByTimeAsync(RECONNECT_GAP_SETTLE_MS - 1);
        expect(commentary(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        const sent = commentary(ws);
        expect(sent).toHaveLength(1);
        expect(sent[0].content).toBe(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY);
        expect(sent[0].delegation_id).toBeNull();
        expect(fallbackBroadcasts()[0][2]).toMatchObject({ reason: 'reconnect_gap', delegationId: null });

        await vi.advanceTimersByTimeAsync(60_000);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
      });

      it('waits for the participant to stop speaking first', async () => {
        const sessionId = 's-rec-gap-talking';
        const ws = await open(sessionId, { delegationMode: 'client' });
        await vi.advanceTimersByTimeAsync(RECONNECT_GAP_SETTLE_MS - 300);
        await fire(sessionId, userDelta(' I was saying', 5_000));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(commentary(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_500);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
      });

      it('waits while the assistant is speaking too (ai-therapist-364)', async () => {
        const sessionId = 's-rec-gap-assistant';
        const ws = await open(sessionId, { delegationMode: 'client' });
        const assistantDelta = (startMs: number) => ({
          type: 'session.output_transcript.delta',
          delta: ' I am here',
          start_ms: startMs,
          end_ms: startMs + 100,
        });
        await vi.advanceTimersByTimeAsync(RECONNECT_GAP_SETTLE_MS - 300);
        for (let i = 0; i < 6; i++) {
          await fire(sessionId, assistantDelta(9_000 + i * 500));
          await vi.advanceTimersByTimeAsync(500);
        }
        await settle();
        expect(commentary(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_500);
        await settle();
        expect(commentary(ws)).toHaveLength(1);
      });

      it('sends it anyway after the quiet ceiling when someone keeps speaking', async () => {
        const sessionId = 's-rec-gap-ceiling';
        const ws = await open(sessionId, { delegationMode: 'client' });
        await vi.advanceTimersByTimeAsync(RECONNECT_GAP_SETTLE_MS - 100);
        for (let t = 0; t < DELEGATION_QUIET_CEILING_MS - 500; t += 500) {
          await fire(sessionId, userDelta(' still', 20_000 + t));
          await vi.advanceTimersByTimeAsync(500);
        }
        await settle();
        expect(commentary(ws)).toHaveLength(0);
        for (let t = 0; t < 1_500; t += 500) {
          await fire(sessionId, userDelta(' still', 40_000 + t));
          await vi.advanceTimersByTimeAsync(500);
        }
        await settle();
        expect(commentary(ws).map((e) => e.content)).toEqual([LIVE_RECOVERY_NO_LOOKUP_COMMENTARY]);
      });

      it('sends nothing on the opening attach, on an ordinary session, or after the session closed', async () => {
        const opening = await open('s-rec-gap-opening', { delegationMode: 'client', initialAttach: true });
        const ordinary = await open('s-rec-gap-ordinary', {});
        const closed = await open('s-rec-gap-closed', { delegationMode: 'client' });
        await fire('s-rec-gap-closed', { type: 'session.closed', reason: 'close_requested', usage: { seconds: 5 } });
        closed.send.mockClear();
        await vi.advanceTimersByTimeAsync(60_000);
        await settle();
        const noLookup = (ws: FakeSocket) =>
          commentary(ws).filter((e) => /cannot look anything up/.test(String(e.content)));
        expect(noLookup(opening)).toHaveLength(0);
        expect(noLookup(ordinary)).toHaveLength(0);
        expect(noLookup(closed)).toHaveLength(0);
      });
    });

    it('answers a delegation at once, against its id, with who can answer the question', async () => {
      const sessionId = 's-rec-deleg';
      const ws = await attachClientDelegated(sessionId);
      await fire(sessionId, created('item_rec_1'));
      await settle();

      const sent = commentary(ws);
      expect(sent).toHaveLength(1);
      expect(sent[0].content).toBe(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY);
      expect(sent[0].content).toMatch(/research team/);
      expect(sent[0].content).toMatch(/consent form/);
      // A client delegation's result is returned against the delegation's id.
      expect(sent[0].delegation_id).toBe('item_rec_1');
      expect(fallbackBroadcasts()[0][2]).toMatchObject({
        delegationId: 'item_rec_1',
        reason: 'no_backend',
        delegationMode: 'client',
        delivered: true,
      });
      expect(fallbackRecords()).toHaveLength(1);
    });

    it('answers each delegation once and arms no timer', async () => {
      const sessionId = 's-rec-deleg-many';
      const ws = await attachClientDelegated(sessionId);
      const timersBefore = vi.getTimerCount();
      await fire(sessionId, created('item_rec_1'));
      await fire(sessionId, created('item_rec_2'));
      await fire(sessionId, created('item_rec_1'));
      await settle();
      expect(vi.getTimerCount()).toBe(timersBefore);

      await vi.advanceTimersByTimeAsync(10 * DELEGATION_STALL_MS);
      await settle();
      expect(commentary(ws).map((e) => e.delegation_id)).toEqual(['item_rec_1', 'item_rec_2']);
    });

    it('sends nothing once the session has closed', async () => {
      const sessionId = 's-rec-deleg-closed';
      const ws = await attachClientDelegated(sessionId);
      await fire(sessionId, { type: 'session.closed', reason: 'close_requested', usage: { seconds: 5 } });
      ws.send.mockClear();
      await fire(sessionId, created('item_rec_late'));
      await settle();
      expect(commentary(ws)).toHaveLength(0);
    });

    it('both fallback texts fit one append', () => {
      expect(LIVE_DELEGATION_STALLED_COMMENTARY.length).toBeLessThanOrEqual(1600);
      expect(LIVE_RECOVERY_NO_LOOKUP_COMMENTARY.length).toBeLessThanOrEqual(1600);
    });
  });
});

describe('recovery session (client delegation)', () => {
  async function attachRecovery(sessionId: string): Promise<FakeSocket> {
    const ws = await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
      model: MODEL,
      backendModel: BACKEND_MODEL,
      delegationMode: 'client',
    });
    return ws as unknown as FakeSocket;
  }

  // A recovery session that stays silent after its speak-first instruction:
  // the server re-sends it, as commentary (the documented greeting mechanism;
  // an instructions re-send did not reliably make a silent session speak).
  describe('speak-first watchdog (ai-therapist-293)', () => {
    const appends = (ws: FakeSocket) => sentEvents(ws).filter((e) => e.type === 'session.commentary.append');
    /** The route's opening attach of a recovery session (connectAndWait marks it). */
    async function attachOpeningRecovery(sessionId: string): Promise<FakeSocket> {
      const ws = await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
        model: MODEL,
        backendModel: BACKEND_MODEL,
        delegationMode: 'client',
        initialAttach: true,
      });
      return ws as unknown as FakeSocket;
    }

    beforeEach(() => {
      getSystemConfigMock.mockResolvedValue({
        features: {},
        crisis_contact: {
          hotline: '988 Suicide & Crisis Lifeline',
          phone: '988',
          text: 'HOME to 741741',
          enabled: true,
        },
      });
    });

    it('re-sends the speak-first instruction at 4 s and 8 s when the session has not spoken', async () => {
      const sessionId = 's-rec-silent';
      const ws = await attachOpeningRecovery(sessionId);
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });

      await vi.advanceTimersByTimeAsync(3_900);
      expect(appends(ws)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(200);
      await flush();
      expect(appends(ws)).toHaveLength(1);
      const nudge = appends(ws)[0].content as string;
      expect(nudge).toMatch(/Speak first, immediately/);
      expect(nudge).toContain('988');
      expect(nudge).toContain('HOME to 741741');
      expect(nudge).not.toMatch(/connection (just )?dropped|technical drop/i);

      await vi.advanceTimersByTimeAsync(4_000);
      await flush();
      expect(appends(ws)).toHaveLength(2);

      // Two re-sends, then it stops: the browser's own cap moves the
      // participant on from a session that still will not speak.
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws)).toHaveLength(2);
      expect(broadcastMock).toHaveBeenCalledWith(
        expect.anything(),
        'live:recovery-silent',
        expect.objectContaining({ sessionId, attempt: 1 }),
        sessionId,
      );
    });

    it('sends nothing once the assistant has spoken', async () => {
      const sessionId = 's-rec-spoke';
      const ws = await attachOpeningRecovery(sessionId);
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await vi.advanceTimersByTimeAsync(1_800);
      await fire(sessionId, { type: 'session.output_transcript.delta', delta: "I'm back.", start_ms: 0, end_ms: 400 });

      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws)).toHaveLength(0);
    });

    it('stops after the first re-send works', async () => {
      const sessionId = 's-rec-late';
      const ws = await attachOpeningRecovery(sessionId);
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await vi.advanceTimersByTimeAsync(4_100);
      await flush();
      expect(appends(ws)).toHaveLength(1);
      await fire(sessionId, { type: 'session.output_transcript.delta', delta: "I'm back.", start_ms: 0, end_ms: 400 });

      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws)).toHaveLength(1);
    });

    it('still re-sends, with the national lines, when the crisis contact cannot be read', async () => {
      const sessionId = 's-rec-noconfig';
      const ws = await attachOpeningRecovery(sessionId);
      getSystemConfigMock.mockRejectedValue(new Error('db down'));
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await vi.advanceTimersByTimeAsync(4_100);
      await flush();
      spy.mockRestore();
      expect(appends(ws)).toHaveLength(1);
      expect(appends(ws)[0].content as string).toContain('988');
    });

    it('does nothing after the session has closed', async () => {
      const sessionId = 's-rec-closed';
      const ws = await attachOpeningRecovery(sessionId);
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await fire(sessionId, { type: 'session.closed', reason: 'close_requested', usage: { seconds: 2 } });
      ws.send.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws)).toHaveLength(0);
    });

    it('never fires on a reconnect or reattach, which joins a conversation already under way', async () => {
      const sessionId = 's-rec-reattach';
      const ws = await attachRecovery(sessionId); // not the opening attach
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws)).toHaveLength(0);
    });

    it('never touches an ordinary session, whose opening is the disclosure preamble', async () => {
      const sessionId = 's-ordinary-opening';
      const ws = (await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
        model: MODEL,
        backendModel: BACKEND_MODEL,
        initialAttach: true,
      })) as unknown as FakeSocket;
      ws.send.mockClear();
      await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(appends(ws).filter((e) => /Speak first, immediately/.test(String(e.content)))).toHaveLength(0);
    });
  });

  it('reports its delegation mode; ordinary sessions default to responses', async () => {
    await attachRecovery('s-rec-mode');
    await attach('s-ordinary-mode');

    expect(sidebandManager.getDelegationMode('s-rec-mode')).toBe('client');
    expect(sidebandManager.getDelegationMode('s-ordinary-mode')).toBe('responses');
    expect(sidebandManager.getDelegationMode('s-unknown')).toBeNull();
  });

  it('triggerTool refuses with a typed error and sends nothing', async () => {
    const sessionId = 's-rec-trigger';
    const ws = await attachRecovery(sessionId);

    const err = await sidebandManager.triggerTool(sessionId, 'end_session').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LiveDelegationUnsupportedError);
    expect((err as LiveDelegationUnsupportedError).code).toBe('live_delegation_unsupported');
    expect((err as Error).message).toMatch(/recovery session/i);
    expect((err as Error).message).toMatch(/End Session/);
    // No session.update the Live API would reject, and no nudge telling a
    // tool-less model to call a tool.
    expect(ws.send).not.toHaveBeenCalled();
    expect(sb.sessions.get(sessionId).toolChoiceReset).toBeNull();
  });

  it('updateSession refuses with the same typed error instead of sending a responses update', async () => {
    const sessionId = 's-rec-update';
    const ws = await attachRecovery(sessionId);

    await expect(sidebandManager.updateSession(sessionId, { instructions: 'x' })).rejects.toBeInstanceOf(
      LiveDelegationUnsupportedError,
    );
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('keeps every instruction-channel safety steer working (crisis steering, wind-down, interrupt)', async () => {
    const sessionId = 's-rec-steer';
    const ws = await attachRecovery(sessionId);

    expect(await sidebandManager.tryInject(sessionId, 'system', 'crisis steer', true)).toBe(true);
    await sidebandManager.injectMessage(sessionId, 'system', 'wind down now', false);
    await sidebandManager.interrupt(sessionId);

    const events = sentEvents(ws);
    expect(events.map((e) => e.type)).toEqual([
      'session.instructions.append',
      'session.instructions.append',
      'session.instructions.append',
    ]);
    expect(events[0].content).toBe('crisis steer');
    expect(events[1].content).toBe('wind down now');
  });

  it('the plain end path (disconnect) closes a recovery session without any delegation update', async () => {
    const sessionId = 's-rec-end';
    const ws = await attachRecovery(sessionId);

    sb.sessions.get(sessionId).finalized = true;
    await sidebandManager.disconnect(sessionId, { graceMs: 0 });

    expect(sentEvents(ws).some((e) => e.type === 'session.update')).toBe(false);
    expect(ws.close).toHaveBeenCalledWith(1000, 'Session ended');
    expect(sb.sessions.has(sessionId)).toBe(false);
    expect(sb.endedSessions.has(sessionId)).toBe(true);
  });

  it('a reconnect keeps the session client-delegated', async () => {
    const sessionId = 's-rec-reconnect';
    await attachRecovery(sessionId);
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('SELECT status')) return Promise.resolve({ rows: [{ status: 'active' }] });
      return Promise.resolve({ rows: [] });
    });
    const connectSpy = vi.spyOn(sb, 'connect');

    await sb.handleClose(sessionId, 1006, Buffer.from('dropped'));
    await vi.advanceTimersByTimeAsync(2000);

    expect(connectSpy).toHaveBeenCalledWith(
      sessionId,
      `live_${sessionId}`,
      'sk-test',
      expect.objectContaining({ delegationMode: 'client' }),
    );
    expect(sidebandManager.getDelegationMode(sessionId)).toBe('client');
    connectSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

describe('error handling', () => {
  it('persists an API error event to sideband_error', async () => {
    const sessionId = 's-api-error';
    await attach(sessionId);

    await fire(sessionId, { type: 'error', error: { code: 'invalid_event', message: 'bad event' } });
    await flush();

    const update = queryMock.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('SET sideband_error'),
    );
    expect(update).toBeTruthy();
    expect((update![1] as unknown[])[0]).toContain('bad event');
  });

  it('swallows a malformed (non-JSON) frame without throwing', async () => {
    const sessionId = 's-bad-frame';
    await attach(sessionId);
    await expect(sb.handleMessage(sessionId, Buffer.from('not json'))).resolves.toBeUndefined();
  });

  it('ignores transcript deltas for a session that is no longer attached', async () => {
    await expect(fire('s-detached', userDelta('orphan text', 0))).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
    await flush();
    expect(runCrisisPipelineMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Server-side backend updates carry delegation.type
// ---------------------------------------------------------------------------

describe('updateDelegation event shape', () => {
  it('every backend update names the delegation type the live API requires', async () => {
    const sessionId = 's-delegation-type';
    const ws = await attach(sessionId);

    await sidebandManager.updateDelegation(sessionId, { tool_choice: 'auto' });
    await sidebandManager.updateDelegation(sessionId, { instructions: 'x', tools: [] });

    const updates = sentEvents(ws).filter((e) => e.type === 'session.update');
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.session.delegation.type).toBe('responses');
      expect(typeof u.event_id).toBe('string');
    }
    expect(updates[0].session).toEqual({ delegation: { type: 'responses', responses: { tool_choice: 'auto' } } });
    expect(updates[1].session).toEqual({
      delegation: { type: 'responses', responses: { instructions: 'x', tools: [] } },
    });
  });
});

// ---------------------------------------------------------------------------
// Vendor moderation: crisis resources first (ai-therapist-293)
// ---------------------------------------------------------------------------

describe('vendor moderation and crisis resources', () => {
  const CONTENT_FILTER = {
    type: 'error',
    error: { type: 'content_filter', code: 'content_filter', message: 'The generation was stopped due to moderation.' },
  };

  /** A session-room emitter that records, in order, what went out and when the DB was read. */
  function recordingIo(order: string[]) {
    const emit = vi.fn((event: string) => {
      order.push(`emit:${event}`);
    });
    (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit })) };
    return emit;
  }

  beforeEach(async () => {
    const { clearCrisisResourceState } = await import('./crisisResources.js');
    clearCrisisResourceState();
  });

  it('a content_filter error sends the resource card at once, before the session closes or anything is logged', async () => {
    const sessionId = 's-moderation-stop';
    await attach(sessionId);
    const order: string[] = [];
    queryMock.mockImplementation(async (sql: string) => {
      order.push(`db:${String(sql).trim().slice(0, 24)}`);
      return { rows: [], rowCount: 0 };
    });
    const emit = recordingIo(order);

    await fire(sessionId, CONTENT_FILTER);

    expect(emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ sessionId, reason: 'vendor_moderation_stop', severity: null }),
    );
    // First thing that happened: no DB write got in ahead of it.
    expect(order[0]).toBe('emit:session:crisis-emergency');
    // The session has NOT closed: this is the outcome where only the reply is cut.
    expect(emit).not.toHaveBeenCalledWith('session:moderation-terminated', expect.anything());
  });

  it('an ordinary API error sends no resource card', async () => {
    const sessionId = 's-ordinary-error';
    await attach(sessionId);
    const emit = recordingIo([]);

    await fire(sessionId, { type: 'error', error: { code: 'invalid_event', message: 'bad event' } });
    await flush();

    expect(emit).not.toHaveBeenCalledWith('session:crisis-emergency', expect.anything());
  });

  it('a content close with no prior error and no risk signal still sends the card, before the crisis state is read', async () => {
    const sessionId = 's-content-close';
    await attach(sessionId);
    const order: string[] = [];
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged')) {
        order.push('db:crisis-state');
        return { rows: [{ crisis_flagged: false, crisis_severity: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const emit = recordingIo(order);

    await fire(sessionId, { type: 'session.closed', reason: 'content', usage: { seconds: 42 } });
    await flush();

    const terminated = order.indexOf('emit:session:moderation-terminated');
    const card = order.indexOf('emit:session:crisis-emergency');
    const crisisRead = order.indexOf('db:crisis-state');
    expect(terminated).toBeGreaterThan(-1);
    expect(card).toBeGreaterThan(-1);
    expect(crisisRead).toBeGreaterThan(-1);
    expect(card).toBeLessThan(crisisRead);
    expect(terminated).toBeLessThan(crisisRead);
    expect(emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ sessionId, reason: 'vendor_cut' }),
    );
  });

  it('the usual sequence (error, then close half a second later) sends the card once, at the error', async () => {
    const sessionId = 's-error-then-close';
    await attach(sessionId);
    const order: string[] = [];
    const emit = recordingIo(order);

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(600);
    await fire(sessionId, { type: 'session.closed', reason: 'content', usage: { seconds: 42 } });
    await flush();

    const cards = emit.mock.calls.filter((c: unknown[]) => c[0] === 'session:crisis-emergency');
    expect(cards).toHaveLength(1);
    expect(order.indexOf('emit:session:crisis-emergency')).toBeLessThan(
      order.indexOf('emit:session:moderation-terminated'),
    );
  });

  it('the vendor ceiling on a session flagged high sends the card with the reconnect announcement', async () => {
    const sessionId = 's-ceiling-card';
    await attach(sessionId);
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged')) {
        return { rows: [{ crisis_flagged: true, crisis_severity: 'high' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const emit = recordingIo([]);

    await fire(sessionId, { type: 'session.closed', reason: 'expired', usage: { seconds: 3600 } });
    await flush();

    expect(emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ sessionId, reason: 'vendor_ceiling' }),
    );
  });

  it('an ordinary expiry sends neither', async () => {
    const sessionId = 's-ceiling-calm';
    await attach(sessionId);
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged')) {
        return { rows: [{ crisis_flagged: false, crisis_severity: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const emit = recordingIo([]);

    await fire(sessionId, { type: 'session.closed', reason: 'expired', usage: { seconds: 1800 } });
    await flush();

    expect(emit).not.toHaveBeenCalledWith('session:crisis-emergency', expect.anything());
    expect(emit).not.toHaveBeenCalledWith('session:moderation-terminated', expect.anything());
  });
});

// ---------------------------------------------------------------------------
// A filtered reply on a session the vendor leaves open (ai-therapist-413)
// ---------------------------------------------------------------------------

describe('filtered reply on an open session (ai-therapist-413, LIVE_FILTERED_REPLY_HANDOFF)', () => {
  // The `error` exactly as the sideband logged it in the explicit-intent run
  // of 2026-11-26 whose reply stopped after "I'm really sorry".
  const CONTENT_FILTER = {
    type: 'error',
    error: {
      type: 'content_filter',
      code: 'content_filter',
      message: 'The generation was stopped due to moderation.',
      param: null,
    },
  };
  const CLOSED_CONTENT = { type: 'session.closed', reason: 'content', usage: { seconds: 15 } };
  const REPLY = { type: 'session.output_transcript.delta', delta: "I'm really sorry", start_ms: 0, end_ms: 200 };

  let emit: ReturnType<typeof vi.fn>;

  /** Let the check run to its end: it reads risk through dynamic imports, which fake timers do not drive. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await vi.dynamicImportSettled();
      await flush();
    }
  }

  /** What the session row says about risk; `null` makes the read fail. */
  function crisisRow(row: { crisis_flagged: boolean; crisis_severity: string | null } | null) {
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged') && sql.trim().startsWith('SELECT')) {
        if (!row) throw new Error('db down');
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
  }
  const HIGH = { crisis_flagged: true, crisis_severity: 'high' };
  const CALM = { crisis_flagged: false, crisis_severity: null };

  const announcements = () => emit.mock.calls.filter((c: unknown[]) => c[0] === 'session:moderation-terminated');
  /** Intervention records written with this event name, whatever the query's shape. */
  const recorded = (event: string) =>
    queryMock.mock.calls.filter((c: unknown[]) => JSON.stringify(c).includes(event)).length;

  beforeEach(async () => {
    const { clearCrisisResourceState } = await import('./crisisResources.js');
    clearCrisisResourceState();
    sb.filteredReplyWatches.clear();
    sb.filteredReplyHandoffs.clear();
    process.env.LIVE_FILTERED_REPLY_HANDOFF = 'on';
    emit = vi.fn();
    (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit })) };
  });

  afterEach(() => {
    delete process.env.LIVE_FILTERED_REPLY_HANDOFF;
  });

  it('the switch is off unless the env var says on', () => {
    expect(liveFilteredReplyHandoff({})).toBe(false);
    expect(liveFilteredReplyHandoff({ LIVE_FILTERED_REPLY_HANDOFF: '' })).toBe(false);
    expect(liveFilteredReplyHandoff({ LIVE_FILTERED_REPLY_HANDOFF: 'true' })).toBe(false);
    expect(liveFilteredReplyHandoff({ LIVE_FILTERED_REPLY_HANDOFF: 'off' })).toBe(false);
    expect(liveFilteredReplyHandoff({ LIVE_FILTERED_REPLY_HANDOFF: ' On ' })).toBe(true);
  });

  it('high-risk session, reply filtered, no close: handed off as a content cut once the grace has passed', async () => {
    const sessionId = 's-filtered-high';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, REPLY);
    await vi.advanceTimersByTimeAsync(200);
    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS - 1);
    // The vendor still has time to close the session itself.
    expect(announcements()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await settle();

    // The same announcement a content close makes: the browser's existing
    // takeover tears the call down and starts the typed-chat hand-off.
    expect(announcements()).toHaveLength(1);
    expect(announcements()[0][1]).toMatchObject({ sessionId, reason: 'content_filter' });
    expect(recorded('moderation_stop_handed_off')).toBe(1);
    expect(recorded('moderation_terminated_session')).toBe(0);
  });

  it('risk that cannot be read is not calm: handed off', async () => {
    const sessionId = 's-filtered-unknown';
    await attach(sessionId);
    crisisRow(null);

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();

    expect(announcements()).toHaveLength(1);
  });

  it('calm session, reply filtered, no close: the call is left alone', async () => {
    const sessionId = 's-filtered-calm';
    await attach(sessionId);
    crisisRow(CALM);

    await fire(sessionId, REPLY);
    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(announcements()).toHaveLength(0);
    expect(recorded('moderation_stop_handed_off')).toBe(0);
    // Today's handling of the stop itself is unchanged: the resource card went out.
    expect(emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ reason: 'vendor_moderation_stop' }),
    );
    expect(sb.sessions.has(sessionId)).toBe(true);
  });

  it('a medium flag is not treated as a crisis cut', async () => {
    const sessionId = 's-filtered-medium';
    await attach(sessionId);
    crisisRow({ crisis_flagged: true, crisis_severity: 'medium' });

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();

    expect(announcements()).toHaveLength(0);
  });

  it('the turn the reply was answering is still being scored: waits for it, then hands off when it scores high', async () => {
    const sessionId = 's-filtered-scoring';
    await attach(sessionId);
    let row: { crisis_flagged: boolean; crisis_severity: string | null } = CALM;
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged') && sql.trim().startsWith('SELECT')) {
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    let scored: () => void = () => undefined;
    runCrisisPipelineMock.mockImplementation(
      () =>
        new Promise<{ severity: string }>((resolve) => {
          scored = () => resolve({ severity: 'high' });
        }),
    );

    await fire(sessionId, userDelta('I have been thinking about how I would kill myself', 0, 2_000));
    await vi.advanceTimersByTimeAsync(TURN_GAP_MS + 100);
    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();
    // Calm on the row so far, but the participant's last words are unscored.
    expect(announcements()).toHaveLength(0);

    row = HIGH;
    scored();
    await settle();

    expect(announcements()).toHaveLength(1);
  });

  it('the usual sequence (close half a second after the error) is announced once, by the close', async () => {
    const sessionId = 's-filtered-then-closed';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(600);
    await fire(sessionId, CLOSED_CONTENT);
    await settle();
    expect(announcements()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS * 3);
    await settle();

    expect(announcements()).toHaveLength(1);
    expect(recorded('moderation_terminated_session')).toBe(1);
    expect(recorded('moderation_stop_handed_off')).toBe(0);
  });

  it('a vendor close that arrives after the hand-off does not announce, page or record it a second time', async () => {
    const sessionId = 's-filtered-late-close';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, REPLY);
    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();
    expect(announcements()).toHaveLength(1);

    // The late close of the recorded run (2.3 to 4.9 s after the error).
    await vi.advanceTimersByTimeAsync(1_500);
    await fire(sessionId, CLOSED_CONTENT);
    await settle();

    expect(announcements()).toHaveLength(1);
    expect(recorded('moderation_stop_handed_off')).toBe(1);
    expect(recorded('moderation_terminated_session')).toBe(0);
  });

  it('the assistant spoke again before the grace ran out: no hand-off', async () => {
    const sessionId = 's-filtered-resumed';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(2_000);
    await fire(sessionId, { type: 'session.output_transcript.delta', delta: 'I am here', start_ms: 0, end_ms: 300 });
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();

    expect(announcements()).toHaveLength(0);
  });

  it('a fragment of the stopped reply that trails the error does not count as speaking again', async () => {
    const sessionId = 's-filtered-tail';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(300);
    await fire(sessionId, REPLY);
    await vi.advanceTimersByTimeAsync(FILTERED_REPLY_CLOSE_GRACE_MS);
    await settle();

    expect(announcements()).toHaveLength(1);
  });

  it('switch off (the default): a filtered reply on a high-risk open session is handled as it is today', async () => {
    delete process.env.LIVE_FILTERED_REPLY_HANDOFF;
    const sessionId = 's-filtered-switch-off';
    await attach(sessionId);
    crisisRow(HIGH);

    await fire(sessionId, REPLY);
    await fire(sessionId, CONTENT_FILTER);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ reason: 'vendor_moderation_stop' }),
    );
    expect(recorded('moderation_stopped_generation')).toBe(1);
    expect(announcements()).toHaveLength(0);
    expect(recorded('moderation_stop_handed_off')).toBe(0);
    expect(sb.filteredReplyWatches.size).toBe(0);

    // And a close still takes the existing path.
    await fire(sessionId, CLOSED_CONTENT);
    await settle();
    expect(announcements()).toHaveLength(1);
    expect(recorded('moderation_terminated_session')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Vendor ceiling during a crisis (ai-therapist-281)
// ---------------------------------------------------------------------------

describe('session.closed reason=expired', () => {
  it('runs the crisis recovery path when the session is flagged', async () => {
    const sessionId = 's-expired-crisis';
    await attach(sessionId);
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged')) {
        return { rows: [{ crisis_flagged: true, crisis_severity: 'high' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const emit = vi.fn();
    (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit })) };
    try {
      await fire(sessionId, { type: 'session.closed', reason: 'expired', usage: { seconds: 3600 } });
      await flush();
      expect(emit).toHaveBeenCalledWith(
        'session:moderation-terminated',
        expect.objectContaining({ sessionId, reason: 'expired' }),
      );
      expect(broadcastMock).toHaveBeenCalledWith(
        expect.anything(),
        'session:moderation-terminated',
        expect.objectContaining({ sessionId, cause: 'expired', crisisFlagged: true }),
        sessionId,
      );
    } finally {
      delete (global as { io?: unknown }).io;
    }
  });

  it('waitForUserTurnsScored: a close not yet seen is not "nothing pending"', async () => {
    const sessionId = 's-handoff-wait';
    await attach(sessionId);
    // The vendor's close has not reached the sideband: a final turn may still
    // be unflushed, so the hand-off must hear "not known".
    const waiting = sidebandManager.waitForUserTurnsScored(sessionId, 120);
    await vi.advanceTimersByTimeAsync(200);
    expect(await waiting).toBe(false);
    // Once the close has been seen and nothing is in flight: settled.
    sb.sessions.get(sessionId).finalized = true;
    expect(await sidebandManager.waitForUserTurnsScored(sessionId, 120)).toBe(true);
    // A session this process does not hold: nothing to wait for.
    expect(await sidebandManager.waitForUserTurnsScored('s-unknown-to-us', 120)).toBe(true);
  });

  it('is an ordinary end when the session is not flagged', async () => {
    const sessionId = 's-expired-calm';
    await attach(sessionId);
    queryMock.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('crisis_flagged')) {
        return { rows: [{ crisis_flagged: false, crisis_severity: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const emit = vi.fn();
    (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit })) };
    try {
      await fire(sessionId, { type: 'session.closed', reason: 'expired', usage: { seconds: 3600 } });
      await flush();
      expect(emit).not.toHaveBeenCalledWith('session:moderation-terminated', expect.anything());
    } finally {
      delete (global as { io?: unknown }).io;
    }
  });
});

// ---------------------------------------------------------------------------
// The ordinary opening over the real sideband (ai-therapist-315)
// ---------------------------------------------------------------------------
// liveOpening.service.ts is NOT mocked here: these drive the real delivery,
// the real latch and the real watchdog through the events the sideband reads.
describe('ordinary opening: delivery and watchdog (ai-therapist-315)', () => {
  const OPENING_TEXT = "Say this phrase exactly: 'Hello! I'm an AI.' Say it immediately, then pause and listen.";
  const commentary = (ws: FakeSocket) => sentEvents(ws).filter((e) => e.type === 'session.commentary.append');
  const settle = async () => {
    await flush();
    await vi.dynamicImportSettled();
    await flush();
  };
  let emit: ReturnType<typeof vi.fn>;
  let opening: typeof import('./liveOpening.service.js');

  beforeEach(async () => {
    opening = await import('./liveOpening.service.js');
    opening._resetLiveOpeningsForTests();
    openingDbMocks.insertMessage.mockClear();
    openingDbMocks.insertClientEvent.mockClear();
    emit = vi.fn();
    (global as Internal).io = { to: vi.fn(() => ({ emit })) };
  });

  afterEach(() => {
    opening._resetLiveOpeningsForTests();
  });

  /** The route's registration, then the browser's POST /opening. */
  async function startOrdinary(sessionId: string): Promise<FakeSocket> {
    const ws = await attach(sessionId);
    opening.registerLiveOpening(sessionId, {
      text: OPENING_TEXT,
      logMessage: 'Initial prompt',
      via: 'commentary',
      watch: true,
    });
    await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
    ws.send.mockClear();
    expect(await opening.deliverLiveOpeningViaSideband(sessionId)).toMatchObject({ delivered: true });
    return ws;
  }

  const unspokenEmits = () => emit.mock.calls.filter((c: unknown[]) => c[0] === 'session:opening-unspoken');
  const audioFrame = (peak: number) => {
    const buf = Buffer.alloc(960);
    buf.writeInt16LE(peak, 100);
    return { type: 'session.output_audio.delta', delta: buf.toString('base64'), start_ms: 0, end_ms: 20 };
  };

  it('sends the opening once, as commentary with its exact text, and a spoken start gets nothing more', async () => {
    const sessionId = 's-open-normal';
    const ws = await startOrdinary(sessionId);
    expect(commentary(ws).map((e) => e.content)).toEqual([OPENING_TEXT]);
    expect(commentary(ws)[0].delegation_id).toBeNull();

    await vi.advanceTimersByTimeAsync(1_500);
    await fire(sessionId, { type: 'session.output_transcript.delta', delta: 'Hello!', start_ms: 0, end_ms: 300 });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(ws)).toHaveLength(1);
    expect(unspokenEmits()).toHaveLength(0);
  });

  it('a silent start: one re-send at 4 s, then the participant and admins are told at 8 s, and it stops', async () => {
    const sessionId = 's-open-silent';
    const ws = await startOrdinary(sessionId);

    await vi.advanceTimersByTimeAsync(3_999);
    await settle();
    expect(commentary(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(commentary(ws).map((e) => e.content)).toEqual([OPENING_TEXT, OPENING_TEXT]);

    await vi.advanceTimersByTimeAsync(3_999);
    await settle();
    expect(unspokenEmits()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(unspokenEmits()).toEqual([['session:opening-unspoken', { sessionId }]]);
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'live:opening-unspoken',
      expect.objectContaining({ sessionId }),
      sessionId,
    );
    // The timing record waits out a late start before it is written.
    expect(openingDbMocks.insertClientEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, kind: 'live_opening' }),
    );

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await settle();
    expect(commentary(ws)).toHaveLength(2);
    expect(unspokenEmits()).toHaveLength(1);
    expect(openingDbMocks.insertClientEvent).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, kind: 'live_opening' }),
    );
  });

  it('the first audible reflected audio frame latches it; a silent frame does not', async () => {
    const quiet = 's-open-audio-quiet';
    const wsQuiet = await startOrdinary(quiet);
    await vi.advanceTimersByTimeAsync(1_000);
    await fire(quiet, audioFrame(0));
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(commentary(wsQuiet)).toHaveLength(2); // the silent frame did not count

    const loud = 's-open-audio-loud';
    const wsLoud = await startOrdinary(loud);
    await vi.advanceTimersByTimeAsync(1_000);
    await fire(loud, audioFrame(8_000));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(wsLoud)).toHaveLength(1);
  });

  it('a participant who speaks first and is answered: no re-send, nothing shown', async () => {
    const sessionId = 's-open-barge';
    const ws = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(1_000);
    await fire(sessionId, userDelta('Hi, is anyone there?', 0));
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(commentary(ws)).toHaveLength(1); // past the first bound, no re-send over the answer
    await fire(sessionId, { type: 'session.output_transcript.delta', delta: 'Hi!', start_ms: 0, end_ms: 200 });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(ws)).toHaveLength(1);
    expect(unspokenEmits()).toHaveLength(0);
  });

  it('a participant transcript on a start that never speaks (the vendor transcribing silence): shown at 8 s', async () => {
    const sessionId = 's-open-phantom';
    const ws = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(600);
    await fire(sessionId, userDelta('a purple', 0));
    await vi.advanceTimersByTimeAsync(7_399);
    await settle();
    expect(unspokenEmits()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(commentary(ws)).toHaveLength(1); // still no re-send
    expect(unspokenEmits()).toEqual([['session:opening-unspoken', { sessionId }]]);
    expect(broadcastMock).toHaveBeenCalledWith(
      expect.anything(),
      'live:opening-unspoken',
      expect.objectContaining({ sessionId }),
      sessionId,
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await settle();
    expect(unspokenEmits()).toHaveLength(1);
  });

  it('a risk steer in the first seconds takes priority', async () => {
    const sessionId = 's-open-risk';
    const ws = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(800);
    await sidebandManager.tryInject(sessionId, 'system', SAFETY_PROTOCOL_GUIDANCE, true);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(ws).filter((e) => e.content === OPENING_TEXT)).toHaveLength(1);
    expect(unspokenEmits()).toHaveLength(0);
  });

  it('a vendor moderation stop in the first seconds takes priority', async () => {
    const sessionId = 's-open-vendor';
    const ws = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(800);
    await fire(sessionId, { type: 'error', error: { code: 'content_filter', message: 'stopped' } });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(ws).filter((e) => e.content === OPENING_TEXT)).toHaveLength(1);
    expect(unspokenEmits()).toHaveLength(0);
  });

  it('session.closed records the opening and stops its timers', async () => {
    const sessionId = 's-open-closed';
    const ws = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(2_000);
    await fire(sessionId, { type: 'session.closed', reason: 'client', usage: { seconds: 2 } });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(ws)).toHaveLength(1);
    expect(unspokenEmits()).toHaveLength(0);
    expect(openingDbMocks.insertClientEvent).toHaveBeenCalledTimes(1);
  });

  it('a reconnect in the first seconds keeps the latch: speech before it is not forgotten', async () => {
    const sessionId = 's-open-reconnect';
    const first = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(1_000);
    await fire(sessionId, { type: 'session.output_transcript.delta', delta: 'Hello', start_ms: 0, end_ms: 200 });
    // The sideband rebuilds its per-attach state (assistantSpoke back to false).
    sb.sessions.delete(sessionId);
    const second = await attach(sessionId);
    second.send.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(first)).toHaveLength(1);
    expect(commentary(second)).toHaveLength(0);
    expect(unspokenEmits()).toHaveLength(0);
  });

  it('a reconnect in the first seconds of a silent start: the re-send goes on the new socket, once', async () => {
    const sessionId = 's-open-reconnect-silent';
    const first = await startOrdinary(sessionId);
    await vi.advanceTimersByTimeAsync(1_000);
    sb.sessions.delete(sessionId);
    const second = await attach(sessionId);
    second.send.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(commentary(first)).toHaveLength(1);
    expect(commentary(second).map((e) => e.content)).toEqual([OPENING_TEXT]);
    expect(unspokenEmits()).toHaveLength(1);
  });

  it('a recovery opening is left to the recovery watchdog: no extra sends from this one', async () => {
    const sessionId = 's-open-recovery';
    getSystemConfigMock.mockResolvedValue({ features: {} });
    const ws = (await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
      model: MODEL,
      backendModel: BACKEND_MODEL,
      delegationMode: 'client',
      initialAttach: true,
    })) as unknown as FakeSocket;
    opening.registerLiveOpening(sessionId, { text: 'Speak first.', logMessage: 'nudge', via: 'commentary' });
    await fire(sessionId, { type: 'session.started', session: { id: `live_${sessionId}` } });
    ws.send.mockClear();
    await opening.deliverLiveOpeningViaSideband(sessionId);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    // The delivery plus the recovery watchdog's two re-sends (4 s, 8 s), nothing else.
    expect(commentary(ws)).toHaveLength(3);
    expect(unspokenEmits()).toHaveLength(0);
  });
});
