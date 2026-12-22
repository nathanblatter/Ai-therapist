// Voice vendor connection health (PRD S3): unknown until traffic proves it,
// degraded after two failures in a row on one signal, ONE alert per incident,
// ONE restored notice, and nothing but an error class in either.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  noteVendorFailure,
  noteVendorSuccess,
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
