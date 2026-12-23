// Parts of turn handling (sideband/turns.ts) that no other test covers.
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ broadcast: vi.fn(async () => undefined) }));

vi.mock('ws', () => ({ default: Object.assign(vi.fn(), { OPEN: 1 }) }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.broadcast }));

import { sidebandManager } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

afterEach(() => {
  for (const kept of [sb.sessions, sb.userTurnWork, sb.endedSessions, sb.filteredReplyHandoffs]) kept.clear();
  (global as unknown as { io: unknown }).io = undefined;
  m.broadcast.mockClear();
});

describe('waiting for a turn to be scored', () => {
  it('a score still in flight when the time runs out is "not known", never "scored"', async () => {
    let scored = () => {};
    sb.userTurnWork.set('s', new Set([new Promise<void>((resolve) => (scored = resolve))]));
    expect(await sidebandManager.waitForUserTurnsScored('s', 40)).toBe(false);

    const waiting = sidebandManager.waitForUserTurnsScored('s', 5_000);
    sb.userTurnWork.get('s').clear();
    scored();
    expect(await waiting).toBe(true);
  });
});

describe('the quiet check-in', () => {
  const isOpen = () => sb.turns.quietCheckInDeps.isOpen('s');

  it('may speak only while the call is open: not once it has ended or was handed to typed chat', () => {
    expect(isOpen()).toBe(false);
    sb.sessions.set('s', { ws: { readyState: 1 }, finalized: false });
    expect(isOpen()).toBe(true);
    for (const over of [sb.endedSessions, sb.filteredReplyHandoffs]) {
      over.add('s');
      expect(isOpen()).toBe(false);
      over.delete('s');
    }
    sb.sessions.get('s').finalized = true;
    expect(isOpen()).toBe(false);
  });
});

describe('the transcript staff watch', () => {
  it('keeps one row per turn and speaker, and starts a new one when a turn ends', () => {
    (global as unknown as { io: unknown }).io = {};
    sb.sessions.set('s', { attachSeq: 2, userTurnIndex: 0, assistantTurnIndex: 0 });
    const row = (role: 'user' | 'assistant', final: boolean) => sb.turns.emitTranscript('s', { role, final });
    expect([row('user', false), row('user', false), row('user', true)]).toEqual(Array(3).fill('live-user-2-0'));
    expect(row('assistant', true)).toBe('live-assistant-2-0');
    expect(row('user', false)).toBe('live-user-2-1');
    expect(row('assistant', false)).toBe('live-assistant-2-1');
  });
});
