// The vendor closing a call cancels the wait that a stopped reply started.
import { expect, it, vi } from 'vitest';

vi.mock('ws', () => ({ default: Object.assign(vi.fn(), { OPEN: 1 }) }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));

import { sidebandManager } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

it('a close cancels the filtered-reply wait of its own session only', async () => {
  const fired = vi.fn();
  sb.filteredReplyWatches.set('closing', setTimeout(fired, 60_000));
  sb.filteredReplyWatches.set('other', setTimeout(fired, 60_000));
  await sb.handleEvent('closing', { type: 'session.closed', reason: 'close_requested' });
  expect([...sb.filteredReplyWatches.keys()]).toEqual(['other']);
  clearTimeout(sb.filteredReplyWatches.get('other'));
  sb.filteredReplyWatches.clear();
});
