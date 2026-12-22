// The bounded `state_unknown` exception of the researcher redaction gate
// ("new fail-open path 7"): only while the state read is failing, at most
// STATE_UNKNOWN_MAX_MINUTES per researcher per session; an integrity event at
// the first such view of a session (per surface) and one when the read
// recovers, both through the held writer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logMock }));
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn(), flushHeldIntegrityEvents: vi.fn() }));
vi.mock('./heldIntegrityEvents.js', () => ({
  noteIntegrityEventHeld: integrity.noteIntegrityEvent,
  flushHeldIntegrityEvents: integrity.flushHeldIntegrityEvents,
}));

import {
  FEED_VIEWER,
  STATE_UNKNOWN_FORGET_MS,
  STATE_UNKNOWN_MAX_MINUTES,
  _resetGateStateOutageForTests,
  allowStateUnknownView,
  gateStateOutageOpen,
  noteGateStateReadFailed,
  noteGateStateReadOk,
  noteUnconfirmedDutyDelivery,
  UNCONFIRMED_DUTY_NOTE_EVERY_MS,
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
  const firstView = (sessionId: string, surface: 'route' | 'feed') => ({
    sessionId,
    kind: 'gate_state_unknown_view',
    reason: 'state_read_failed',
    detail: { phase: 'first_view', surface, recipient_class: 'off_duty', max_minutes: 15 },
  });
  const events = () => integrity.noteIntegrityEvent.mock.calls.map((c) => c[0]);

  // Harness audit row 14 (v): the only row used to be written when the read
  // recovered, so an outage that outlived the process left none.
  it('an integrity event AT THE FIRST VIEW of a session, per surface, while the outage is still open', () => {
    noteGateStateReadFailed();
    noteGateStateReadFailed();
    noteGateStateReadFailed();
    expect(logMock.error).toHaveBeenCalledTimes(1);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();

    allowStateUnknownView(7, 's1');
    expect(events()).toEqual([firstView('s1', 'route')]);
    // More views of it by a route, by anyone: no second row.
    for (let i = 0; i < 3; i++) allowStateUnknownView(7, 's1');
    allowStateUnknownView(8, 's1');
    expect(events()).toHaveLength(1);
    // The live feed is another surface (it reaches every researcher of the
    // organisation read as off duty), and another session is another row.
    allowStateUnknownView(FEED_VIEWER, 's1');
    allowStateUnknownView(FEED_VIEWER, 's1');
    allowStateUnknownView(8, 's2');
    expect(events()).toEqual([firstView('s1', 'route'), firstView('s1', 'feed'), firstView('s2', 'route')]);
    // One error line when it opened and one per first view.
    expect(logMock.error).toHaveBeenCalledTimes(4);
  });

  it('and ONE more per session when the read recovers, with the count and the length; held rows are flushed', () => {
    noteGateStateReadFailed();
    for (let i = 0; i < 4; i++) allowStateUnknownView(7, 's1');
    allowStateUnknownView(8, 's1');
    allowStateUnknownView(8, 's2');
    integrity.noteIntegrityEvent.mockClear();

    vi.setSystemTime(Date.now() + 90_000);
    noteGateStateReadOk();
    expect(events()).toEqual([
      {
        sessionId: 's1',
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: { phase: 'recovery', views: 5, outage_ms: 90_000, max_minutes: 15 },
      },
      {
        sessionId: 's2',
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: { phase: 'recovery', views: 1, outage_ms: 90_000, max_minutes: 15 },
      },
    ]);
    // The database answers again: whatever it refused during the outage is
    // written now.
    expect(integrity.flushHeldIntegrityEvents).toHaveBeenCalledTimes(1);
    // Over: a second "ok" writes nothing more.
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(2);
  });

  it('a new outage records its first views again', () => {
    noteGateStateReadFailed();
    allowStateUnknownView(7, 's1');
    noteGateStateReadOk();
    integrity.noteIntegrityEvent.mockClear();
    noteGateStateReadFailed();
    allowStateUnknownView(7, 's1');
    expect(events()).toEqual([firstView('s1', 'route')]);
  });

  it('an outage in which nothing was served writes nothing; a refused view is not counted or recorded', () => {
    noteGateStateReadFailed();
    noteGateStateReadOk();
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();

    noteGateStateReadFailed();
    allowStateUnknownView(7, 's1');
    vi.setSystemTime(Date.now() + 20 * MIN);
    expect(allowStateUnknownView(7, 's1')).toBe(false);
    // A viewer past the allowance on a session nobody was served: no row.
    noteGateStateReadOk();
    noteGateStateReadFailed();
    integrity.noteIntegrityEvent.mockClear();
    expect(allowStateUnknownView(7, 's1')).toBe(false);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('with no outage, a read that works does nothing at all (the normal path)', () => {
    noteGateStateReadOk();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(integrity.flushHeldIntegrityEvents).not.toHaveBeenCalled();
  });
});

describe('content delivered to sockets on duty by their last reading only', () => {
  it('one integrity event per session per interval, saying how many sockets and how old the reading was', () => {
    noteUnconfirmedDutyDelivery('s1', 2, 125_000);
    noteUnconfirmedDutyDelivery('s1', 3, 130_000);
    noteUnconfirmedDutyDelivery('s2', 1, 4_000);
    expect(integrity.noteIntegrityEvent.mock.calls.map((c) => c[0])).toEqual([
      {
        sessionId: 's1',
        kind: 'gate_state_unknown_view',
        reason: 'duty_read_failed',
        detail: {
          phase: 'first_view',
          surface: 'feed',
          recipient_class: 'on_duty_unconfirmed',
          sockets_this_process: 2,
          oldest_duty_reading_age_s: 125,
        },
      },
      expect.objectContaining({ sessionId: 's2', reason: 'duty_read_failed' }),
    ]);
    vi.setSystemTime(Date.now() + UNCONFIRMED_DUTY_NOTE_EVERY_MS + 1);
    noteUnconfirmedDutyDelivery('s1', 1, 900_000);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(3);
  });
});
