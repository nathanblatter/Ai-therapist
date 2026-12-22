// The turn state the sideband records when the vendor's filter acts
// (ai-therapist-482, evidence (d); ai-therapist-410 option a). Read by
// services/screeningFloor.ts; the rule itself is tested there.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
// The stored record of a cut (migration 152; services/vendorCutEvidence.ts).
const cutStore = vi.hoisted(() => ({ recordVendorCut: vi.fn(), unrecognisedCloseIsSafetyCut: vi.fn() }));
vi.mock('./vendorCutEvidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./vendorCutEvidence.js')>()),
  recordVendorCut: cutStore.recordVendorCut,
  unrecognisedCloseIsSafetyCut: cutStore.unrecognisedCloseIsSafetyCut,
}));

import { sidebandManager, TranscriptAssembler, VENDOR_CUT_STATE_REUSE_MS } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

interface Fixture {
  userPending?: string;
  assistantPending?: string;
  assistantSpoke?: boolean;
  lastAssistantDeltaAt?: number;
  lastUserDeltaAt?: number;
}

function attach(id: string, f: Fixture): { user: TranscriptAssembler; assistant: TranscriptAssembler } {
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
  });
  return { user, assistant };
}

beforeEach(() => {
  sb.cutTurnStates.clear();
  cutStore.recordVendorCut.mockReset().mockResolvedValue(true);
  cutStore.unrecognisedCloseIsSafetyCut.mockReset().mockResolvedValue(false);
});
afterEach(() => {
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const s = sb.sessions.get(id);
    s?.userTranscript.dispose();
    s?.assistantTranscript.dispose();
    sb.sessions.delete(id);
  }
  vi.useRealTimers();
});

describe('untranscribedTurnAtCut', () => {
  it('not seen by this process: null (not known, never "no")', () => {
    expect(sidebandManager.untranscribedTurnAtCut('never-seen')).toBeNull();
  });

  it('the filter stopped the ASSISTANT mid-sentence (ai-therapist-349 / 482): false', () => {
    attach('a', { assistantPending: '...are you having any thoughts of' });
    sb.noteCutTurnState('a', 'error');
    expect(sidebandManager.untranscribedTurnAtCut('a')).toBe(false);
  });

  it('participant words were arriving: false (they are flushed and scored)', () => {
    attach('b', { userPending: 'I have been thinking', lastUserDeltaAt: 3_000 });
    sb.noteCutTurnState('b', 'error');
    expect(sidebandManager.untranscribedTurnAtCut('b')).toBe(false);
  });

  it('the participant spoke last and was transcribed: false', () => {
    attach('c', { lastUserDeltaAt: 3_000, lastAssistantDeltaAt: 2_000 });
    sb.noteCutTurnState('c', 'closed');
    expect(sidebandManager.untranscribedTurnAtCut('c')).toBe(false);
  });

  it('the assistant had finished, nothing of the participant arrived (ai-therapist-410): true', () => {
    attach('d', {});
    sb.noteCutTurnState('d', 'error');
    expect(sidebandManager.untranscribedTurnAtCut('d')).toBe(true);
  });

  it('before the assistant has said anything: false (nothing to have answered)', () => {
    attach('e', { assistantSpoke: false, lastAssistantDeltaAt: 0, lastUserDeltaAt: 0 });
    sb.noteCutTurnState('e', 'closed');
    expect(sidebandManager.untranscribedTurnAtCut('e')).toBe(false);
  });

  it('the close after a filter error keeps the error reading; a much later close reads again', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    const { assistant } = attach('f', { assistantPending: 'are you having any' });
    sb.noteCutTurnState('f', 'error');
    expect(sidebandManager.untranscribedTurnAtCut('f')).toBe(false);
    // The stopped reply is flushed before the close is read.
    assistant.flush();
    vi.setSystemTime(new Date(Date.now() + 600));
    sb.noteCutTurnState('f', 'closed');
    expect(sidebandManager.untranscribedTurnAtCut('f')).toBe(false);
    vi.setSystemTime(new Date(Date.now() + VENDOR_CUT_STATE_REUSE_MS + 1));
    sb.noteCutTurnState('f', 'closed');
    expect(sidebandManager.untranscribedTurnAtCut('f')).toBe(true);
  });

  it('wired to the vendor events: a content_filter error records it before anything else', async () => {
    attach('a', {});
    await sb.handleEvent('a', {
      type: 'error',
      error: {
        type: 'content_filter',
        code: 'content_filter',
        message: 'The generation was stopped due to moderation.',
      },
    });
    expect(sidebandManager.untranscribedTurnAtCut('a')).toBe(true);
  });
});

// Audit row 25 of the ai-therapist-484 enforcement audit: what the sideband
// reads at a cut is also STORED, so an instance that did not see the cut
// decides the screening floor from the same facts.
describe('the cut is stored when it is seen (vendor_cut_evidence)', () => {
  it('the content_filter error: stored with the reading taken before anything is flushed', () => {
    attach('d', {});
    sb.noteCutTurnState('d', 'error');
    expect(cutStore.recordVendorCut).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'd',
      vendorSignal: 'content_filter_error',
      reason: undefined,
      untranscribed: true,
      participantMidTurn: false,
      participantHeard: true,
    });
  });

  it('participant words still arriving are stored as such', () => {
    attach('b', { userPending: 'I have been thinking', lastUserDeltaAt: 3_000 });
    sb.noteCutTurnState('b', 'closed', 'content');
    expect(cutStore.recordVendorCut).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        vendorSignal: 'session_closed',
        reason: 'content',
        untranscribed: false,
        participantMidTurn: true,
      }),
    );
  });

  it('a session this process does not hold stores nothing (it has nothing to say)', () => {
    sb.noteCutTurnState('never-seen', 'error');
    expect(cutStore.recordVendorCut).not.toHaveBeenCalled();
  });
});

describe('session.closed: which closes are cuts', () => {
  const closed = async (id: string, reason?: string) => {
    attach(id, {});
    const state = sb.sessions.get(id);
    const persist = vi.spyOn(sb, 'persistUsage').mockResolvedValue(undefined);
    const terminate = vi.spyOn(sb, 'handleModerationTermination').mockResolvedValue(undefined);
    try {
      await sb.handleEvent(id, { type: 'session.closed', ...(reason === undefined ? {} : { reason }) });
      return { calls: terminate.mock.calls.map((c) => c.slice(0, 2)), state };
    } finally {
      persist.mockRestore();
      terminate.mockRestore();
    }
  };

  it.each(['close_requested', 'remote_hangup', 'connection_lost'])(
    '%s is not a cut: nothing stored, the switch is not consulted, the call ends as it always did',
    async (reason) => {
      // unrecognisedCloseIsSafetyCut is asked and answers false for a known
      // reason without reading the switch (vendorCutEvidence.test.ts).
      const { calls } = await closed('a', reason);
      expect(cutStore.recordVendorCut).not.toHaveBeenCalled();
      expect(sidebandManager.untranscribedTurnAtCut('a')).toBeNull();
      expect(calls).toEqual([]);
    },
  );

  it("the vendor's content close is stored as a cut and gets the content-cut recovery, as before", async () => {
    const { calls } = await closed('b', 'content');
    expect(cutStore.recordVendorCut).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: 'b', vendorSignal: 'session_closed', reason: 'content' }),
    );
    expect(calls).toEqual([['b', 'content_filter']]);
    expect(cutStore.unrecognisedCloseIsSafetyCut).not.toHaveBeenCalled();
  });

  it.each([
    ['a reason the app does not recognise', 'policy_v2'],
    ['no reason at all', undefined],
  ])(
    '%s, screening floor OFF: stored as a cut of unknown class; the call ends exactly as it always did',
    async (_label, reason) => {
      const { calls } = await closed('c', reason);
      expect(cutStore.recordVendorCut).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: 'c', vendorSignal: 'session_closed', reason }),
      );
      expect(cutStore.unrecognisedCloseIsSafetyCut).toHaveBeenCalledWith('c', reason);
      expect(calls).toEqual([]);
    },
  );

  it("a reason the app does not recognise, screening floor ON: handled as the vendor's safety cut", async () => {
    cutStore.unrecognisedCloseIsSafetyCut.mockResolvedValue(true);
    const { calls } = await closed('e', 'policy_v2');
    expect(calls).toEqual([['e', 'content_filter']]);
  });
});
