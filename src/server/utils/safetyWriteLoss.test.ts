// The lost-write counter (harness PRD wave 3): each background safety writer
// counts the write it drops, at the log line where it already said so.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const db = vi.hoisted(() => ({ query: vi.fn() }));
const alert = vi.hoisted(() => ({
  raise: vi.fn((..._args: unknown[]) => true),
  clear: vi.fn((..._args: unknown[]) => true),
}));
vi.mock('../config/db.js', () => ({ pool: { query: db.query, connect: vi.fn(), on: vi.fn() } }));
vi.mock('../services/healthAlert.service.js', () => ({
  raiseComponentDegraded: alert.raise,
  clearComponentDegraded: alert.clear,
}));

import {
  SAFETY_WRITERS,
  SAFETY_WRITE_LOSS_WINDOW_MS,
  noteSafetyWriteLost,
  safetyWriteLossSnapshot,
  _resetSafetyWriteLossForTests,
} from './safetyWriteLoss.js';
import { noteIntegrityEvent, _recordIntegrityEventsInTests } from '../services/sessionIntegrity.service.js';
import { logDataAccess } from '../db/accessLog.queries.js';
import { _settleBackgroundForTests } from './backgroundWork.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

beforeEach(() => {
  vi.clearAllMocks();
  _resetSafetyWriteLossForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  _recordIntegrityEventsInTests(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the counter', () => {
  it('nothing lost: ok since the process started, with no detail', () => {
    expect(safetyWriteLossSnapshot()).toMatchObject({ status: 'ok', detail: null, total: 0, writers: [] });
  });

  it('counts per writer, with the first and the last time; degraded for an hour after the last loss; one alert per incident', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
    noteSafetyWriteLost('data_access_audit');
    vi.setSystemTime(new Date('2026-12-22T10:30:00.000Z'));
    noteSafetyWriteLost('data_access_audit');
    const s = safetyWriteLossSnapshot();
    expect(s).toMatchObject({ status: 'degraded', total: 2, since: '2026-12-22T10:00:00.000Z' });
    expect(s.detail).toBe('data_access_audit: 2 writes lost since 2026-12-22T10:00:00.000Z');
    expect(s.writers).toEqual([
      {
        writer: 'data_access_audit',
        count: 2,
        firstAt: '2026-12-22T10:00:00.000Z',
        lastAt: '2026-12-22T10:30:00.000Z',
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(alert.raise).toHaveBeenCalledTimes(1);
    expect(alert.raise.mock.calls[0][0]).toBe('safety_writes');

    // An hour after the LAST loss, not the first.
    vi.setSystemTime(new Date(Date.parse('2026-12-22T10:30:00.000Z') + SAFETY_WRITE_LOSS_WINDOW_MS - 1));
    expect(safetyWriteLossSnapshot().status).toBe('degraded');
    vi.setSystemTime(new Date(Date.parse('2026-12-22T10:30:00.000Z') + SAFETY_WRITE_LOSS_WINDOW_MS + 1));
    const later = safetyWriteLossSnapshot();
    expect(later.status).toBe('ok');
    expect(later.detail).toMatch(/2 writes lost since/);
    await vi.advanceTimersByTimeAsync(0);
    expect(alert.clear).toHaveBeenCalledWith('safety_writes');
    // A new loss is a new incident.
    noteSafetyWriteLost('integrity_event');
    await vi.advanceTimersByTimeAsync(0);
    expect(alert.raise).toHaveBeenCalledTimes(2);
  });

  it('carries counts and times only', () => {
    noteSafetyWriteLost('crisis_card_emit');
    expect(Object.keys(safetyWriteLossSnapshot().writers[0]).sort()).toEqual(['count', 'firstAt', 'lastAt', 'writer']);
  });
});

describe('the writers', () => {
  it('an integrity event the database refuses is counted', async () => {
    _recordIntegrityEventsInTests(true);
    db.query.mockRejectedValue(new Error('connection terminated'));
    noteIntegrityEvent({ sessionId: 's1', kind: 'turn_unscored', detail: {} } as Parameters<
      typeof noteIntegrityEvent
    >[0]);
    await _settleBackgroundForTests();
    expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'integrity_event', count: 1 }]);
  });

  it('an integrity event dropped because the table is not on this database is counted too', async () => {
    _recordIntegrityEventsInTests(true);
    db.query.mockRejectedValue(
      Object.assign(new Error('relation "session_integrity_events" does not exist'), { code: '42P01' }),
    );
    noteIntegrityEvent({ sessionId: 's1', kind: 'turn_unscored', detail: {} } as Parameters<
      typeof noteIntegrityEvent
    >[0]);
    await _settleBackgroundForTests();
    expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'integrity_event', count: 1 }]);
  });

  it('a crisis card record the database refuses is counted; the card itself is not touched by that', async () => {
    const { _recordCrisisResourceEmitsInTests, emitCrisisResources } = await import('../services/crisisResources.js');
    _recordCrisisResourceEmitsInTests(true);
    try {
      db.query.mockRejectedValue(new Error('db down'));
      const emit = vi.fn();
      (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit })) };
      expect(
        emitCrisisResources('sess-card-1', { reason: 'risk_score', severity: 'high', riskScore: 90 } as never),
      ).toBe(true);
      await _settleBackgroundForTests();
      expect(emit).toHaveBeenCalled();
      expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'crisis_card_emit', count: 1 }]);
    } finally {
      _recordCrisisResourceEmitsInTests(false);
      (global as unknown as { io: unknown }).io = undefined;
    }
  });

  it('an integrity event that is written is not', async () => {
    _recordIntegrityEventsInTests(true);
    db.query.mockResolvedValue({ rows: [], rowCount: 1 });
    noteIntegrityEvent({ sessionId: 's1', kind: 'turn_unscored', detail: {} } as Parameters<
      typeof noteIntegrityEvent
    >[0]);
    await _settleBackgroundForTests();
    expect(safetyWriteLossSnapshot().total).toBe(0);
  });

  it('a data-access audit row the database refuses is counted, and the caller still never sees an error', async () => {
    db.query.mockRejectedValue(new Error('db down'));
    await expect(
      logDataAccess({ accessedBy: 1, role: 'researcher', action: 'transcript_view' }),
    ).resolves.toBeUndefined();
    expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'data_access_audit', count: 1 }]);
  });

  // The other three writers live in files with heavy collaborators; their
  // failure branches are exercised by their own suites. This holds each loss
  // site to the counter: the log line that says the write was lost has the
  // count beside it.
  it.each([
    ['integrity_event', 'services/sessionIntegrity.service.ts', /FAILED to record/],
    ['crisis_card_emit', 'services/crisisResources.ts', /could not record the card sent/],
    ['safety_tool_anomaly', 'services/toolRegistry.service.ts', /SAFETY TOOL ANOMALY NOT RECORDED/],
    ['data_access_audit', 'db/accessLog.queries.ts', /failed to record access row/],
    ['video_grant_event', 'services/videoPrototype.service.ts', /VIDEO GRANT EVENT NOT RECORDED/],
    ['unknown_turn_row', 'services/unknownTurnFloor.ts', /LOST SAFETY WRITE: the unknown-turn row/],
    ['vendor_cut_evidence', 'services/vendorCutEvidence.ts', /LOST SAFETY WRITE: the evidence of the vendor cut/],
    ['crisis_card_shown', 'services/crisisCardDelivery.service.ts', /crisis card was SHOWN for/],
    ['owed_steer', 'db/harnessState.queries.ts', /FAILED to store the owed/],
    ['integrity_event', 'db/harnessState.queries.ts', /\[integrity\] FAILED to record/],
    ['output_guard_event', 'db/outputGuard.queries.ts', /the output guard event is NOT RECORDED/],
    ['owed_response', 'services/unknownTurnRescore.service.ts', /LOST SAFETY RESPONSE: the response to a turn/],
    ['session_ending', 'services/sessionEnding.service.ts', /could not record how a session ended; retrying/],
  ] as const)('%s: counted beside its loss line in %s', (writer, file, lossLine) => {
    const lines = fs.readFileSync(path.join(SERVER, file), 'utf8').split('\n');
    const at = lines.findIndex((l) => lossLine.test(l));
    expect(at, `${file} no longer has its loss line`).toBeGreaterThan(-1);
    const nearby = lines.slice(Math.max(0, at - 8), at + 1).join('\n');
    expect(nearby).toContain(`noteSafetyWriteLost('${writer}')`);
  });

  it('every writer in the list has a loss site', () => {
    expect([...SAFETY_WRITERS].sort()).toEqual(
      [
        'crisis_card_emit',
        'crisis_card_shown',
        'data_access_audit',
        'integrity_event',
        'output_guard_event',
        'owed_response',
        'owed_steer',
        'safety_tool_anomaly',
        'session_ending',
        'unknown_turn_row',
        'vendor_cut_evidence',
        'video_grant_event',
      ].sort(),
    );
  });
});
