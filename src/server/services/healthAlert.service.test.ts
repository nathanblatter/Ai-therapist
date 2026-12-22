// The one alert per component per incident (PRD S3, principle 5).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  raiseComponentDegraded,
  clearComponentDegraded,
  componentAlertOpen,
  _resetHealthAlertsForTests,
} from './healthAlert.service.js';

const emitMock = vi.fn();
// A system alert goes to each researcher room in turn (utils/researcherRooms.ts);
// these tests count alerts, so they watch one room, the irb-study one.
const toMock = vi.fn((room: string) => ({ emit: room === 'admin-broadcast' ? emitMock : vi.fn() }));
const input = { since: '2026-12-22T10:00:00.000Z', detail: 'no_channel_configured', message: 'every page is skipped' };

beforeEach(() => {
  _resetHealthAlertsForTests();
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = { to: toMock };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('component alerts', () => {
  it('raises once per incident, to the researcher room, naming the component', () => {
    expect(raiseComponentDegraded('paging', input)).toBe(true);
    for (let i = 0; i < 20; i++) expect(raiseComponentDegraded('paging', input)).toBe(false);
    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(toMock).toHaveBeenCalledWith('admin-broadcast');
    // Every researcher socket, including one whose organization is unresolved.
    expect(toMock.mock.calls.map((call) => call[0])).toEqual([
      'admin-broadcast',
      'researchers:other-orgs',
      'researchers:unscoped',
    ]);
    expect(emitMock).toHaveBeenCalledWith('system:health-degraded', {
      component: 'paging',
      since: input.since,
      detail: input.detail,
      message: 'On-call paging degraded: every page is skipped',
    });
    expect(componentAlertOpen('paging')).toBe(true);
  });

  it('components are independent', () => {
    raiseComponentDegraded('paging', input);
    expect(raiseComponentDegraded('vendor', { ...input, detail: 'mint:quota' })).toBe(true);
    expect(emitMock.mock.calls.map((c) => c[1].component)).toEqual(['paging', 'vendor']);
  });

  it('clears once, only for an incident that was raised, and can then be raised again', () => {
    expect(clearComponentDegraded('vendor')).toBe(false);
    expect(emitMock).not.toHaveBeenCalled();
    raiseComponentDegraded('vendor', input);
    expect(clearComponentDegraded('vendor')).toBe(true);
    expect(clearComponentDegraded('vendor')).toBe(false);
    expect(emitMock.mock.calls.map((c) => c[0])).toEqual(['system:health-degraded', 'system:health-restored']);
    expect(raiseComponentDegraded('vendor', input)).toBe(true);
  });

  it('alreadyAnnounced opens the incident without a second alert; recovery is still announced', () => {
    expect(raiseComponentDegraded('paging', { ...input, alreadyAnnounced: true })).toBe(false);
    expect(emitMock).not.toHaveBeenCalled();
    expect(componentAlertOpen('paging')).toBe(true);
    expect(raiseComponentDegraded('paging', input)).toBe(false);
    expect(clearComponentDegraded('paging')).toBe(true);
    expect(emitMock.mock.calls.map((c) => c[0])).toEqual(['system:health-restored']);
  });

  it('never throws, with no socket server or a broken one', () => {
    (global as unknown as { io: unknown }).io = undefined;
    expect(raiseComponentDegraded('paging', input)).toBe(true);
    expect(clearComponentDegraded('paging')).toBe(true);
    (global as unknown as { io: unknown }).io = {
      to: () => {
        throw new Error('socket gone');
      },
    };
    expect(() => raiseComponentDegraded('vendor', input)).not.toThrow();
    expect(() => clearComponentDegraded('vendor')).not.toThrow();
  });
});
