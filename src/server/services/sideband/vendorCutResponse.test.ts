// A reply the vendor's filter stopped on a call it left open (ai-therapist-413):
// the cases sidebandManager.service.test.ts does not cover.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ query: vi.fn(), page: vi.fn(async () => undefined) }));

vi.mock('../../config/db.js', () => ({ pool: { query: m.query } }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../../utils/sessionAutoTerminate.js', () => ({ getSessionTimeStatus: () => null }));
vi.mock('../crisisPaging.service.js', () => ({ pageVendorTermination: m.page }));
vi.mock('../crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('../crisisResources.js', () => ({ emitCrisisResources: vi.fn(), hasEmittedHighRiskResources: () => false }));
vi.mock('../sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('../vendorCutEvidence.js', () => ({ recordVendorCut: vi.fn(async () => undefined) }));

import type { LiveSessionState } from './state.js';
import { FILTERED_REPLY_CLOSE_GRACE_MS as GRACE } from './vendorCut.js';
import { VendorCutResponse } from './vendorCutResponse.js';

const row = (severity: string | null) => ({ rows: [{ crisis_flagged: severity !== null, crisis_severity: severity }] });

let state: { finalized: boolean; lastAssistantDeltaAt: number };
let ended: boolean;
let scoring: Map<string, Set<Promise<void>>>;
let cuts: VendorCutResponse;

/** Let time pass, and the dynamic imports that fake timers do not drive. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 3; i++) {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('LIVE_FILTERED_REPLY_HANDOFF', 'on');
  m.page.mockClear();
  m.query.mockReset().mockResolvedValue(row('high'));
  state = { finalized: false, lastAssistantDeltaAt: 0 };
  ended = false;
  scoring = new Map();
  cuts = new VendorCutResponse({
    session: () => state as unknown as LiveSessionState,
    isEnded: () => ended,
    userTurnWork: scoring,
    vendorCutNotedAt: new Map(),
    cutTurnStates: new Map(),
    filteredReplyWatches: new Map(),
    filteredReplyHandoffs: new Set(),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('hands the call to typed chat when the risk is not known to be calm', () => {
  it('the risk read hangs', async () => {
    // Only the risk read hangs; the hand-off then reads the row itself.
    m.query.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(row(null));
    cuts.armFilteredReplyWatch('s');
    await pass(GRACE);
    expect(m.page).not.toHaveBeenCalled();
    await pass(GRACE);
    expect(m.page).toHaveBeenCalledTimes(1);
  });

  it('the session has no row', async () => {
    m.query.mockResolvedValue({ rows: [] });
    cuts.armFilteredReplyWatch('s');
    await pass(GRACE);
    expect(m.page).toHaveBeenCalledTimes(1);
  });

  it("the participant's last words are still unscored when the wait runs out", async () => {
    m.query.mockResolvedValue(row(null));
    scoring.set('s', new Set([new Promise<void>(() => {})]));
    cuts.armFilteredReplyWatch('s');
    await pass(GRACE);
    expect(m.page).not.toHaveBeenCalled();
    await pass(GRACE);
    expect(m.page).toHaveBeenCalledTimes(1);
  });
});

describe('leaves the call alone', () => {
  it('it was ended before the wait ran out', async () => {
    cuts.armFilteredReplyWatch('s');
    ended = true;
    await pass(GRACE);
    expect(m.page).not.toHaveBeenCalled();
  });

  it('it closed while the risk was being read', async () => {
    let answer = (_: unknown) => {};
    m.query.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    cuts.armFilteredReplyWatch('s');
    await pass(GRACE);
    state.finalized = true;
    answer(row('high'));
    await pass(0);
    expect(m.page).not.toHaveBeenCalled();
  });
});

it('a second stopped reply restarts the wait', async () => {
  cuts.armFilteredReplyWatch('s');
  await pass(GRACE - 100);
  cuts.armFilteredReplyWatch('s');
  await pass(GRACE - 100);
  expect(m.page).not.toHaveBeenCalled();
  await pass(100);
  expect(m.page).toHaveBeenCalledTimes(1);
});
