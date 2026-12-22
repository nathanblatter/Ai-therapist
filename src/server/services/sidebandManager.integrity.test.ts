// Unknown is not safe (harness PRD S2), on the sideband: the turns a vendor
// content cut landed on, and a sideband gap longer than the vendor replays
// (audit rows 18 and 25), are RECORDED as integrity events. Nothing here is
// read by the hand-off, the page or the crisis pipeline.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn() }));

vi.mock('ws', () => ({ default: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({ toolRegistry: { executeTool: vi.fn() } }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => integrity);

import {
  sidebandManager,
  TranscriptAssembler,
  SIDEBAND_REPLAY_COVERED_MS,
  VENDOR_CUT_RECORD_REUSE_MS,
} from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

interface Fixture {
  userPending?: string;
  assistantPending?: string;
  assistantSpoke?: boolean;
  lastAssistantDeltaAt?: number;
  lastUserDeltaAt?: number;
  openingAttach?: boolean;
}

const attached: string[] = [];

function attach(id: string, f: Fixture = {}): { user: TranscriptAssembler; assistant: TranscriptAssembler } {
  const user = new TranscriptAssembler(60_000, () => undefined);
  const assistant = new TranscriptAssembler(60_000, () => undefined);
  if (f.userPending) user.add({ delta: f.userPending, start_ms: 0, end_ms: 1 });
  if (f.assistantPending) assistant.add({ delta: f.assistantPending, start_ms: 0, end_ms: 1 });
  sb.sessions.set(id, {
    userTranscript: user,
    assistantTranscript: assistant,
    assistantSpoke: f.assistantSpoke ?? true,
    lastAssistantDeltaAt: f.lastAssistantDeltaAt ?? 2_000,
    lastUserDeltaAt: f.lastUserDeltaAt ?? 1_000,
    openingAttach: f.openingAttach ?? false,
    attachSeq: 1,
  });
  attached.push(id);
  return { user, assistant };
}

const events = () => integrity.noteIntegrityEvent.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.clearAllMocks();
  sb.vendorCutNotedAt.clear();
  sb.sidebandClosedAt.clear();
});
afterEach(() => {
  for (const id of attached.splice(0)) {
    const s = sb.sessions.get(id);
    s?.userTranscript.dispose();
    s?.assistantTranscript.dispose();
    sb.sessions.delete(id);
  }
  vi.useRealTimers();
});

describe('a vendor content cut: which turns it landed on', () => {
  it('the filter stopped the assistant mid-sentence: the assistant turn is recorded as cut', () => {
    attach('cut-a', { assistantPending: '...are you having any thoughts of' });
    sb.noteVendorCutTurns('cut-a', 'content_filter_error');
    expect(events()).toEqual([
      {
        sessionId: 'cut-a',
        kind: 'vendor_cut_assistant_turn',
        reason: 'content_filter_error',
        detail: { assistant_mid_reply: true, attach: 1 },
      },
    ]);
  });

  it('participant words were still arriving: the participant turn is recorded as in flight', () => {
    attach('cut-b', { userPending: 'I have been thinking', lastUserDeltaAt: 3_000 });
    sb.noteVendorCutTurns('cut-b', 'content_filter_error');
    expect(events().map((e) => [e.kind, e.reason])).toEqual([
      ['vendor_cut_assistant_turn', 'content_filter_error'],
      ['vendor_cut_participant_turn', 'in_flight'],
    ]);
    expect(events()[1].detail).toEqual({ cut: 'content_filter_error', scoring_in_flight: false, attach: 1 });
  });

  it('the assistant had finished and nothing of the participant arrived: recorded as untranscribed (ai-therapist-410)', () => {
    attach('cut-c');
    sb.noteVendorCutTurns('cut-c', 'content_close');
    expect(events().map((e) => [e.kind, e.reason])).toEqual([
      ['vendor_cut_assistant_turn', 'content_close'],
      ['vendor_cut_participant_turn', 'untranscribed'],
    ]);
  });

  it('the participant spoke last and was transcribed: only the cut itself is recorded', () => {
    attach('cut-d', { lastUserDeltaAt: 3_000, lastAssistantDeltaAt: 2_000 });
    sb.noteVendorCutTurns('cut-d', 'content_close');
    expect(events().map((e) => e.kind)).toEqual(['vendor_cut_assistant_turn']);
  });

  it('a turn still with the assessor at the cut is noted on the participant event', () => {
    attach('cut-e', { userPending: 'and tonight' });
    const pending = new Promise<void>(() => undefined);
    sb.userTurnWork.set('cut-e', new Set([pending]));
    try {
      sb.noteVendorCutTurns('cut-e', 'content_filter_error');
      expect(events()[1]).toMatchObject({ reason: 'in_flight', detail: { scoring_in_flight: true } });
    } finally {
      sb.userTurnWork.delete('cut-e');
    }
  });

  it('the close that follows a filter error is the same cut: recorded once; a much later close is a new one', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    attach('cut-f', { assistantPending: 'are you having any' });
    sb.noteVendorCutTurns('cut-f', 'content_filter_error');
    vi.setSystemTime(new Date(Date.now() + 600));
    sb.noteVendorCutTurns('cut-f', 'content_close');
    expect(events()).toHaveLength(1);
    vi.setSystemTime(new Date(Date.now() + VENDOR_CUT_RECORD_REUSE_MS + 1));
    sb.noteVendorCutTurns('cut-f', 'content_close');
    expect(events()).toHaveLength(2);
  });

  it('a session this process does not hold records nothing and does not throw', () => {
    expect(() => sb.noteVendorCutTurns('never-seen', 'content_close')).not.toThrow();
    expect(events()).toEqual([]);
  });

  it('wired to the vendor events: a content_filter error records the cut before the reply is flushed', async () => {
    attach('cut-g', { assistantPending: 'I hear you, and' });
    await sb.handleEvent('cut-g', {
      type: 'error',
      error: {
        type: 'content_filter',
        code: 'content_filter',
        message: 'The generation was stopped due to moderation.',
      },
    });
    expect(events()[0]).toMatchObject({
      sessionId: 'cut-g',
      kind: 'vendor_cut_assistant_turn',
      reason: 'content_filter_error',
      detail: { assistant_mid_reply: true },
    });
  });

  it('wired to the vendor events: a content close with no error before it records the cut before the flush', async () => {
    const { user } = attach('cut-i', { userPending: 'I do not think I can', lastUserDeltaAt: 3_000 });
    const flush = vi.spyOn(user, 'flush');
    await sb.handleEvent('cut-i', { type: 'session.closed', reason: 'content' });
    expect(events().map((e) => [e.kind, e.reason])).toEqual([
      ['vendor_cut_assistant_turn', 'content_close'],
      ['vendor_cut_participant_turn', 'in_flight'],
    ]);
    expect(flush).toHaveBeenCalled();
    expect(integrity.noteIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(flush.mock.invocationCallOrder[0]);
  });

  it('wired to the vendor events: an ordinary close records nothing', async () => {
    attach('cut-j');
    await sb.handleEvent('cut-j', { type: 'session.closed', reason: 'close_requested' });
    expect(events()).toEqual([]);
  });

  it('wired to the vendor events: any other error records nothing', async () => {
    attach('cut-h');
    await sb.handleEvent('cut-h', { type: 'error', error: { code: 'rate_limit_exceeded', message: 'x' } });
    expect(events()).toEqual([]);
  });
});

describe('a sideband that rejoins a call (audit row 18)', () => {
  it('away longer than the vendor replays: the gap is recorded with its length', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    attach('gap-a');
    sb.sidebandClosedAt.set('gap-a', Date.now() - 7_000);
    sb.noteSidebandGap('gap-a');
    expect(events()).toEqual([
      { sessionId: 'gap-a', kind: 'sideband_gap', reason: 'reconnect', detail: { away_ms: 7_000, attach: 1 } },
    ]);
    // Left for armReconnectGapWatch, which decides the delegation watch from it.
    expect(sb.sidebandClosedAt.has('gap-a')).toBe(true);
  });

  it('a gap the replay covers is not recorded', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    attach('gap-b');
    sb.sidebandClosedAt.set('gap-b', Date.now() - (SIDEBAND_REPLAY_COVERED_MS - 100));
    sb.noteSidebandGap('gap-b');
    expect(events()).toEqual([]);
  });

  it('a reattach after a restart: the gap is of unknown length, and unknown is recorded as a gap', () => {
    attach('gap-c');
    sb.noteSidebandGap('gap-c');
    expect(events()).toEqual([
      { sessionId: 'gap-c', kind: 'sideband_gap', reason: 'reattach', detail: { away_ms: null, attach: 1 } },
    ]);
  });

  it('the opening attach of a call is not a gap', () => {
    attach('gap-d', { openingAttach: true });
    sb.noteSidebandGap('gap-d');
    expect(events()).toEqual([]);
  });
});

describe('sawSession (what the hand-off asks before trusting "nothing pending")', () => {
  it('false for a session this process never attached to', () => {
    expect(sidebandManager.sawSession('never-attached')).toBe(false);
  });

  it('true once attached, and still true after its state is gone', () => {
    sb.nextAttachSeq('seen-a');
    expect(sidebandManager.sawSession('seen-a')).toBe(true);
    sb.attachSeqs.delete('seen-a');
    expect(sidebandManager.sawSession('seen-a')).toBe(true);
    sb.seenSessions.delete('seen-a');
    expect(sidebandManager.sawSession('seen-a')).toBe(false);
  });

  it('true while the session is held or has a turn being scored', () => {
    attach('seen-b');
    expect(sidebandManager.sawSession('seen-b')).toBe(true);
    sb.userTurnWork.set('seen-c', new Set([Promise.resolve()]));
    try {
      expect(sidebandManager.sawSession('seen-c')).toBe(true);
    } finally {
      sb.userTurnWork.delete('seen-c');
    }
  });
});
