// On-call paging health (PRD S3): a page that would be skipped, or a last page
// nobody received, reads degraded and raises ONE alert; the reading comes from
// configuration and the stored page rows, so it survives a restart.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { targetMock, rowsMock } = vi.hoisted(() => ({ targetMock: vi.fn(), rowsMock: vi.fn() }));
vi.mock('./crisisAlert.service.js', () => ({ describePagingTarget: targetMock }));
vi.mock('../db/pagingHealth.queries.js', () => ({ getRecentPageDeliveries: rowsMock }));

import {
  getPagingHealth,
  notePageDelivery,
  _resetPagingHealthForTests,
  _expirePagingHealthCacheForTests,
} from './pagingHealth.service.js';
import { _resetHealthAlertsForTests } from './healthAlert.service.js';
import type { AlertDelivery, AlertChannelResult } from './crisisAlert.service.js';

const CONFIGURED = { enabled: true, hasPhone: true, channels: { imessage: true, aws_sms: false } };
const emitMock = vi.fn();
const events = (name: string) => emitMock.mock.calls.filter((c) => c[0] === name);

function channel(over: Partial<AlertChannelResult> = {}): AlertChannelResult {
  return { channel: 'imessage', ok: true, error: null, messageIds: [], parts: 1, partsAccepted: 1, ms: 5, ...over };
}
const sent = (...channels: AlertChannelResult[]): AlertDelivery => ({
  delivered: channels.some((c) => c.ok),
  skipped: null,
  channels,
});
const row = (at: string, delivered: boolean, failedChannels: string[] = []) => ({
  at: new Date(at),
  delivered,
  failedChannels,
});

beforeEach(() => {
  _resetPagingHealthForTests();
  _resetHealthAlertsForTests();
  vi.clearAllMocks();
  targetMock.mockResolvedValue(CONFIGURED);
  rowsMock.mockResolvedValue([]);
  // A system alert goes to each researcher room in turn; count one room's.
  (global as unknown as { io: unknown }).io = {
    to: vi.fn((room: string) => ({ emit: room === 'admin-broadcast' ? emitMock : vi.fn() })),
  };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('paging health: configuration', () => {
  it.each([
    [{ ...CONFIGURED, enabled: false }, 'disabled'],
    [{ ...CONFIGURED, hasPhone: false }, 'no_on_call_phone'],
    [{ ...CONFIGURED, channels: { imessage: false, aws_sms: false } }, 'no_channel_configured'],
  ])('a page that would be skipped reads degraded (%#)', async (target, detail) => {
    targetMock.mockResolvedValue(target);
    const s = await getPagingHealth();
    expect(s).toMatchObject({ status: 'degraded', detail, source: 'config' });
    expect(events('system:health-degraded')).toHaveLength(1);
    expect(events('system:health-degraded')[0][1]).toMatchObject({ component: 'paging', detail });
    // The stored rows are not consulted: nothing can be delivered anyway.
    expect(rowsMock).not.toHaveBeenCalled();
  });

  it('alerts once however often it is read, and once more only after a recovery', async () => {
    targetMock.mockResolvedValue({ ...CONFIGURED, hasPhone: false });
    for (let i = 0; i < 5; i++) {
      _expirePagingHealthCacheForTests();
      await getPagingHealth();
    }
    expect(events('system:health-degraded')).toHaveLength(1);

    // Configured again, and nothing has been sent: the configuration incident
    // is over (one restored notice), but the reading is unknown, not ok.
    targetMock.mockResolvedValue(CONFIGURED);
    _expirePagingHealthCacheForTests();
    expect((await getPagingHealth()).status).toBe('unknown');
    expect(events('system:health-restored')).toHaveLength(1);
    _expirePagingHealthCacheForTests();
    await getPagingHealth();
    expect(events('system:health-restored')).toHaveLength(1);

    targetMock.mockResolvedValue({ ...CONFIGURED, enabled: false });
    _expirePagingHealthCacheForTests();
    await getPagingHealth();
    expect(events('system:health-degraded')).toHaveLength(2);
  });

  it('configured with no page on record and none sent by this process is UNKNOWN, never ok', async () => {
    const s = await getPagingHealth();
    expect(s).toMatchObject({ status: 'unknown', detail: 'configured_no_page_evidence', source: 'config' });
    // Since this process first saw the configuration: no evidence since then.
    expect(Number.isNaN(Date.parse(s.since))).toBe(false);
    // Unknown is not an incident: nobody is alerted.
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('a page this process sent and every channel accepted is the evidence that makes it ok', async () => {
    expect((await getPagingHealth()).status).toBe('unknown');
    await notePageDelivery(sent(channel({ ok: true })));
    expect(await getPagingHealth()).toMatchObject({ status: 'ok', detail: null, source: 'process' });
  });

  it('a skipped page raises the alert at that moment, not at the next poll', async () => {
    targetMock.mockResolvedValue({ ...CONFIGURED, channels: { imessage: false, aws_sms: false } });
    await notePageDelivery({ delivered: false, skipped: 'not_configured', channels: [] });
    expect(events('system:health-degraded')).toHaveLength(1);
    expect(events('system:health-degraded')[0][1].message).toMatch(/every page is skipped/);
  });
});

describe('paging health: delivery', () => {
  it('reads the stored rows: the last page undelivered is degraded since the first of that run', async () => {
    rowsMock.mockResolvedValue([
      row('2026-12-20T10:05:00Z', false, ['imessage:http_502']),
      row('2026-12-20T10:00:00Z', false, ['imessage:timeout']),
      row('2026-12-19T08:00:00Z', true),
    ]);
    const s = await getPagingHealth();
    expect(s).toEqual({
      status: 'degraded',
      since: '2026-12-20T10:00:00.000Z',
      detail: 'not_delivered: imessage:http_502',
      source: 'database',
    });
    // Found after a restart: no earlier alert in this process, so raise it.
    expect(events('system:health-degraded')).toHaveLength(1);
  });

  it('a later delivered page is recovery', async () => {
    rowsMock.mockResolvedValue([row('2026-12-21T09:00:00Z', true), row('2026-12-20T10:05:00Z', false)]);
    const s = await getPagingHealth();
    expect(s).toMatchObject({ status: 'ok', since: '2026-12-21T09:00:00.000Z', detail: null, source: 'database' });
  });

  it('a page one channel refused is degraded even though it went out', async () => {
    rowsMock.mockResolvedValue([row('2026-12-21T09:00:00Z', true, ['aws_sms:ThrottlingException'])]);
    const s = await getPagingHealth();
    expect(s).toMatchObject({ status: 'degraded', detail: 'channel_failed: aws_sms:ThrottlingException' });
  });

  it('a failed page seen in-process opens the incident without a second alert, and a clean page closes it', async () => {
    expect((await getPagingHealth()).status).toBe('unknown');
    // crisisAlert has already sent system:on-call-paging-failed for this page.
    await notePageDelivery(sent(channel({ ok: false, error: 'http_502', partsAccepted: 0 })));
    const down = await getPagingHealth();
    expect(down).toMatchObject({ status: 'degraded', detail: 'not_delivered: imessage:http_502', source: 'process' });
    expect(events('system:health-degraded')).toHaveLength(0);
    await notePageDelivery(sent(channel({ ok: false, error: 'http_502', partsAccepted: 0 })));
    expect(events('system:health-degraded')).toHaveLength(0);

    await notePageDelivery(sent(channel()));
    expect((await getPagingHealth()).status).toBe('ok');
    expect(events('system:health-restored')).toHaveLength(1);
  });

  it('a page that failed before any channel was tried is announced here (nobody else does)', async () => {
    await notePageDelivery({ delivered: false, skipped: null, channels: [] });
    expect(events('system:health-degraded')).toHaveLength(1);
    expect(events('system:health-degraded')[0][1]).toMatchObject({ component: 'paging', detail: 'not_delivered' });
  });

  it('an unreadable page history is unknown, not ok, and is not an alert', async () => {
    rowsMock.mockRejectedValue(new Error('connection refused'));
    const s = await getPagingHealth();
    expect(s).toMatchObject({ status: 'unknown', detail: 'page_history_unreadable' });
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('a reading that throws is unknown, not ok', async () => {
    targetMock.mockRejectedValue(new Error('boom'));
    expect(await getPagingHealth()).toMatchObject({ status: 'unknown', detail: 'health_read_failed' });
  });

  it('reuses one reading between polls', async () => {
    await getPagingHealth();
    await getPagingHealth();
    await getPagingHealth();
    expect(rowsMock).toHaveBeenCalledTimes(1);
  });
});
