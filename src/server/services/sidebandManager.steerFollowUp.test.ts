// The follow-up to a clinical steer (ai-therapist-313, sideband/steerDelivery.ts)
// on two paths nothing else covers: a steer sent through injectMessage, and a
// link that dies after the steer.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ insertMessagesBatch: vi.fn(async () => undefined) }));

vi.mock('ws', () => ({ default: Object.assign(vi.fn(), { OPEN: 1 }) }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({ insertMessagesBatch: m.insertMessagesBatch }));

import { LIVE_STEER_RESUME_COMMENTARY, sidebandManager, STEER_RESUME_CHECK_MS } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const STEER = '[Clinical guidance] Ask about safety.';

/** A live session whose participant has just finished speaking: a reply is owed. */
function live() {
  const ws = { readyState: 1, send: vi.fn() };
  sb.sessions.set('s', {
    ws,
    finalized: false,
    steerResumeTimers: [],
    lastAssistantDeltaAt: 0,
    lastUserDeltaAt: Date.now() - 2_000,
    lastRiskSteerAt: 0,
    lastOtherSteerAt: 0,
  });
  const sent = (type: string) => ws.send.mock.calls.map(([e]) => JSON.parse(e)).filter((e) => e.type === type);
  return { ws, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  sb.sessions.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  m.insertMessagesBatch.mockClear();
});

it('a steer sent through injectMessage is followed up when the model stays silent', async () => {
  const { sent } = live();
  await sidebandManager.injectMessage('s', 'system', STEER, false);
  expect(sent('session.instructions.append')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(STEER_RESUME_CHECK_MS[0]);
  expect(sent('session.commentary.append').map((e) => e.content)).toEqual([LIVE_STEER_RESUME_COMMENTARY]);
});

it('once the link is dead the follow-up stops: no prompt, and no silence recorded against the model', async () => {
  const { ws, sent } = live();
  expect(await sidebandManager.tryInject('s', 'system', STEER, false)).toBe(true);
  ws.readyState = 3;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent('session.commentary.append')).toEqual([]);
  expect(m.insertMessagesBatch).not.toHaveBeenCalled();
});
