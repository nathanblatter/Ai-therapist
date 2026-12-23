// How long the sideband was away is used once, by the attach that follows
// (sideband/delegationWatcher.ts). Kept, a short gap already dealt with would
// speak for a later attach whose gap is unknown, and a question asked during
// that one would go unwatched.
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('ws', () => ({ default: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({}));

import { sidebandManager, SIDEBAND_REPLAY_COVERED_MS } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

afterEach(() => {
  sb.sessions.clear();
  vi.useRealTimers();
});

it('a gap already dealt with does not stand in for the next one', async () => {
  vi.useFakeTimers();
  const attach = () => {
    const delegationWatches = new Map();
    sb.sessions.set('s', { delegationMode: 'responses', delegationWatches, delegationStallMs: 1, lastRiskSteerAt: 0 });
    return delegationWatches;
  };
  sb.sidebandClosedAt.set('s', Date.now() - (SIDEBAND_REPLAY_COVERED_MS - 100));
  const replayed = attach();
  await sb.delegations.armReconnectGapWatch('s');
  expect(replayed.size).toBe(0); // short: the vendor replayed all of it

  const unknown = attach();
  await sb.delegations.armReconnectGapWatch('s');
  expect(unknown.size).toBe(1);
});
