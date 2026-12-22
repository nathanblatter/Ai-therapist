// The bounded `state_unknown` exception of the researcher redaction gate
// ("new fail-open path 7"): only while the state read is failing, at most
// STATE_UNKNOWN_MAX_MINUTES per researcher per session, one integrity event
// per session per outage.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logMock }));
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => integrity);

import {
  FEED_VIEWER,
  STATE_UNKNOWN_FORGET_MS,
  STATE_UNKNOWN_MAX_MINUTES,
  _resetGateStateOutageForTests,
  allowStateUnknownView,
  gateStateOutageOpen,
  noteGateStateReadFailed,
  noteGateStateReadOk,
} from './gateStateOutage.js';

const MIN = 60_000;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  _resetGateStateOutageForTests();
});
afterEach(() => vi.useRealTimers());

describe('the allowance', () => {
  it('the declared number of minutes is 15', () => {
    expect(STATE_UNKNOWN_MAX_MINUTES).toBe(15);
  });

  it('per researcher per session: allowed for the declared minutes from the first view, then not', () => {
    noteGateStateReadFailed();
    expect(allowStateUnknownView(7, 's1')).toBe(true);
    vi.setSystemTime(Date.now() + STATE_UNKNOWN_MAX_MINUTES * MIN - 1_000);
    expect(allowStateUnknownView(7, 's1')).toBe(true);
    vi.setSystemTime(Date.now() + 2_000);
    expect(allowStateUnknownView(7, 's1')).toBe(false);
    // Another researcher, and another session, each have their own.
    expect(allowStateUnknownView(8, 's1')).toBe(true);
    expect(allowStateUnknownView(7, 's2')).toBe(true);
    expect(allowStateUnknownView(FEED_VIEWER, 's1')).toBe(true);
  });

  it('a read that recovers and fails again does not restart it', () => {
    noteGateStateReadFailed();
    expect(allowStateUnknownView(7, 's1')).toBe(true);
    vi.setSystemTime(Date.now() + 16 * MIN);
    noteGateStateReadOk();
    noteGateStateReadFailed();
    expect(allowStateUnknownView(7, 's1')).toBe(false);
    vi.setSystemTime(Date.now() + STATE_UNKNOWN_FORGET_MS);
    expect(allowStateUnknownView(7, 's1')).toBe(true);
  });

  it('a caller that did not report the failure still opens an outage, so the view is recorded', () => {
    expect(gateStateOutageOpen()).toBe(false);
    expect(allowStateUnknownView(7, 's1')).toBe(true);
    expect(gateStateOutageOpen()).toBe(true);
  });
});

describe('what an outage records', () => {
  it('one error line when it opens, one per session first served, and ONE integrity event per session when it ends', () => {
    noteGateStateReadFailed();
    noteGateStateReadFailed();
    noteGateStateReadFailed();
    expect(logMock.error).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 4; i++) allowStateUnknownView(7, 's1');
    allowStateUnknownView(8, 's1');
    allowStateUnknownView(8, 's2');
    expect(logMock.error).toHaveBeenCalledTimes(3);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 90_000);
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent.mock.calls.map((c) => c[0])).toEqual([
      {
        sessionId: 's1',
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: { views: 5, outage_ms: 90_000, max_minutes: 15 },
      },
      {
        sessionId: 's2',
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: { views: 1, outage_ms: 90_000, max_minutes: 15 },
      },
    ]);
    // Over: a second "ok" writes nothing more.
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(2);
  });

  it('an outage in which nothing was served writes nothing; a refused view is not counted', () => {
    noteGateStateReadFailed();
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();

    noteGateStateReadFailed();
    allowStateUnknownView(7, 's1');
    vi.setSystemTime(Date.now() + 20 * MIN);
    expect(allowStateUnknownView(7, 's1')).toBe(false);
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent.mock.calls[0][0].detail.views).toBe(1);
  });

  it('with no outage, a read that works does nothing at all (the normal path)', () => {
    noteGateStateReadOk();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});
