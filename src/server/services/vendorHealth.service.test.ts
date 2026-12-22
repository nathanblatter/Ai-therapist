// Voice vendor connection health (PRD S3): unknown until traffic proves it,
// degraded after two failures in a row on one signal, ONE alert per incident,
// ONE restored notice, and nothing but an error class in either.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  noteVendorFailure,
  noteVendorSuccess,
  noteSidebandGapSessions,
  noteSidebandGapUnreadable,
  vendorHealthSnapshot,
  _resetVendorHealthForTests,
  SUSTAINED_VENDOR_FAILURES,
} from './vendorHealth.service.js';
import { _resetHealthAlertsForTests } from './healthAlert.service.js';

const emitMock = vi.fn();
// A system alert goes to each researcher room in turn (utils/researcherRooms.ts);
// these tests count alerts, so they watch one room, the irb-study one.
const toMock = vi.fn((room: string) => ({ emit: room === 'admin-broadcast' ? emitMock : vi.fn() }));
const events = (name: string) => emitMock.mock.calls.filter((c) => c[0] === name);

beforeEach(() => {
  _resetVendorHealthForTests();
  _resetHealthAlertsForTests();
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = { to: toMock };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('vendor health', () => {
  it('is unknown, not ok, before any session has started', () => {
    const s = vendorHealthSnapshot();
    expect(s.status).toBe('unknown');
    expect(s.detail).toBe('no_session_since_start');
    expect(Number.isNaN(Date.parse(s.since))).toBe(false);
  });

  it('one failure is not an incident; a failure before any success stays unknown', () => {
    noteVendorFailure('mint', 'timeout');
    expect(SUSTAINED_VENDOR_FAILURES).toBe(2);
    expect(vendorHealthSnapshot().status).toBe('unknown');
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('becomes ok on the first success, with since = that success', () => {
    noteVendorSuccess('mint');
    const s = vendorHealthSnapshot();
    expect(s.status).toBe('ok');
    expect(s.detail).toBeNull();
    const since = s.since;
    noteVendorSuccess('sideband');
    noteVendorSuccess('mint');
    expect(vendorHealthSnapshot().since).toBe(since);
  });

  it('a long run of mint failures is ONE alert naming the component, and the next success is ONE restored notice', () => {
    noteVendorSuccess('mint');
    for (let i = 0; i < 40; i++) noteVendorFailure('mint', 'quota');
    const down = vendorHealthSnapshot();
    expect(down.status).toBe('degraded');
    expect(down.detail).toBe('mint:quota');
    expect(events('system:health-degraded')).toHaveLength(1);
    expect(toMock).toHaveBeenCalledWith('admin-broadcast');
    const alert = events('system:health-degraded')[0][1];
    expect(alert).toMatchObject({ component: 'vendor', detail: 'mint:quota', since: down.since });
    expect(alert.message).toMatch(/^Voice vendor connection degraded: voice sessions are failing to start/);

    noteVendorSuccess('mint');
    noteVendorSuccess('mint');
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(events('system:health-restored')).toHaveLength(1);
    expect(events('system:health-restored')[0][1]).toMatchObject({ component: 'vendor' });
    expect(events('system:health-degraded')).toHaveLength(1);
  });

  it('counts the two signals apart: mint successes do not hide a failing sideband', () => {
    for (let i = 0; i < 3; i++) {
      noteVendorSuccess('mint');
      noteVendorFailure('sideband', 'http_401');
    }
    const s = vendorHealthSnapshot();
    expect(s.status).toBe('degraded');
    expect(s.detail).toBe('sideband:http_401');
    expect(events('system:health-degraded')).toHaveLength(1);
    // A mint success does not close a sideband incident.
    noteVendorSuccess('mint');
    expect(vendorHealthSnapshot().status).toBe('degraded');
    expect(events('system:health-restored')).toHaveLength(0);
    noteVendorSuccess('sideband');
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(events('system:health-restored')).toHaveLength(1);
  });

  it('both signals down is still one incident, closed only when both recover', () => {
    for (let i = 0; i < 2; i++) noteVendorFailure('mint', 'server_error');
    for (let i = 0; i < 2; i++) noteVendorFailure('sideband', 'socket_error');
    expect(vendorHealthSnapshot().detail).toBe('mint:server_error, sideband:socket_error');
    expect(events('system:health-degraded')).toHaveLength(1);
    noteVendorSuccess('mint');
    expect(vendorHealthSnapshot().status).toBe('degraded');
    noteVendorSuccess('sideband');
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(events('system:health-restored')).toHaveLength(1);
  });

  it('keeps only an error class: a message passed by mistake is reduced to safe characters', () => {
    noteVendorFailure('sideband', 'Upgrade rejected for sess_abc: "I want to die" <body>');
    noteVendorFailure('sideband', 'Upgrade rejected for sess_abc: "I want to die" <body>');
    const s = vendorHealthSnapshot();
    expect(s.detail).toMatch(/^sideband:[a-z0-9_]{1,40}$/);
    expect(JSON.stringify(emitMock.mock.calls)).not.toMatch(/[<"]body|I want/);
  });

  it('does not throw without a socket server', () => {
    (global as unknown as { io: unknown }).io = undefined;
    expect(() => {
      noteVendorFailure('mint', 'timeout');
      noteVendorFailure('mint', 'timeout');
      noteVendorSuccess('mint');
    }).not.toThrow();
  });
});

// Audit 484 recount 3, row 18 residual 5: with the gap store unreadable the
// component kept its last reading (often "ok").
describe('the monitoring-gap reading when its store cannot be read', () => {
  const alerts = () => events('system:health-degraded').length;

  it('ok becomes unknown, not ok; one alert however often it is said', () => {
    noteVendorSuccess('sideband');
    expect(vendorHealthSnapshot().status).toBe('ok');
    noteSidebandGapUnreadable('unreadable');
    const first = vendorHealthSnapshot();
    expect(first).toMatchObject({ status: 'unknown', detail: 'sideband_gap:unreadable' });
    const raised = alerts();
    expect(raised).toBe(1);
    expect(String(events('system:health-degraded')[0][1].message)).toMatch(/the last reading is no longer shown/);
    noteSidebandGapUnreadable('unreadable');
    noteSidebandGapUnreadable('unreadable');
    expect(alerts()).toBe(raised);
    expect(vendorHealthSnapshot().since).toBe(first.since);
  });

  it('a degraded gap reading is dropped too: the number it showed is no longer known', () => {
    noteVendorSuccess('sideband');
    noteSidebandGapSessions({ sessions: 2, longestGapMs: 50_000, since: new Date() });
    expect(vendorHealthSnapshot().detail).toMatch(/2_unmonitored/);
    noteSidebandGapUnreadable('unreadable');
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'sideband_gap:unreadable' });
  });

  it('migration 154 missing is its own reading', () => {
    noteSidebandGapUnreadable('migration_154_missing');
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'sideband_gap:migration_154_missing' });
  });

  it('a vendor success while it is unreadable does not make the component ok', () => {
    noteSidebandGapUnreadable('unreadable');
    noteVendorSuccess('sideband');
    noteVendorSuccess('mint');
    expect(vendorHealthSnapshot().status).toBe('unknown');
  });

  it('the next reading that works ends it', () => {
    noteVendorSuccess('sideband');
    noteSidebandGapUnreadable('unreadable');
    noteSidebandGapSessions({ sessions: 0, longestGapMs: 0, since: null });
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(events('system:health-restored')).toHaveLength(1);
    noteSidebandGapUnreadable('unreadable');
    noteSidebandGapSessions({ sessions: 1, longestGapMs: 31_000, since: new Date() });
    expect(vendorHealthSnapshot().status).toBe('degraded');
  });

  // Review of PR 197, F1: on a database without migration 154 this state
  // lasts, and it held the one vendor incident open.
  describe('it never silences the vendor alert', () => {
    const messages = (name = 'system:health-degraded') =>
      events(name).map((c) => `${c[1].component}: ${c[1].message as string}`);

    it.each(['migration_154_missing', 'unreadable'] as const)(
      '%s, then the vendor fails: BOTH alerts; the vendor recovers: its restored notice; the pill is honest',
      (why) => {
        noteSidebandGapUnreadable(why);
        noteVendorFailure('mint', 'quota');
        noteVendorFailure('mint', 'quota');
        expect(messages()).toEqual([
          expect.stringMatching(/^gap_watch: /),
          expect.stringMatching(/^vendor: .*voice sessions are failing to start \(quota, 2 in a row\)/),
        ]);
        expect(vendorHealthSnapshot()).toMatchObject({
          status: 'degraded',
          detail: `mint:quota, sideband_gap:${why}`,
        });
        noteVendorSuccess('mint');
        expect(messages('system:health-restored')).toEqual(['vendor: Voice vendor connection restored']);
        expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: `sideband_gap:${why}` });
        // And the next outage is announced too.
        noteVendorFailure('sideband', 'http_401');
        noteVendorFailure('sideband', 'http_401');
        expect(messages()).toHaveLength(3);
        expect(messages()[2]).toMatch(/the monitoring connection to live voice sessions is failing/);
      },
    );

    it('the store is readable again: its own restored notice, and the vendor incident is not touched', () => {
      noteVendorFailure('mint', 'quota');
      noteVendorFailure('mint', 'quota');
      noteSidebandGapUnreadable('unreadable');
      noteSidebandGapSessions({ sessions: 0, longestGapMs: 0, since: null });
      expect(messages('system:health-restored')).toEqual(['gap_watch: Monitoring gap watch restored']);
      expect(vendorHealthSnapshot().status).toBe('degraded');
    });

    it('unmonitored sessions were on alert when the store went away: not announced as over, and a vendor failure is heard', () => {
      noteSidebandGapSessions({ sessions: 1, longestGapMs: 40_000, since: new Date() });
      noteSidebandGapUnreadable('unreadable');
      expect(events('system:health-restored')).toHaveLength(0);
      noteVendorFailure('mint', 'timeout');
      noteVendorFailure('mint', 'timeout');
      expect(messages().at(-1)).toMatch(/^vendor: .*failing to start/);
    });

    it('a vendor failure during an unmonitored-session incident is heard as well, again after it recovered', () => {
      noteSidebandGapSessions({ sessions: 1, longestGapMs: 40_000, since: new Date() });
      for (let i = 0; i < 5; i++) noteVendorFailure('mint', 'timeout');
      expect(messages()).toHaveLength(2);
      noteVendorSuccess('mint');
      for (let i = 0; i < 5; i++) noteVendorFailure('mint', 'timeout');
      expect(messages()).toHaveLength(3);
    });
  });
});
