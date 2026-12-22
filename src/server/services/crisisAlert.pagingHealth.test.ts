// crisisAlert tells the health strip what every page did (PRD S3), including a
// page it skipped, and can say where a page would go without sending one.
// fetch is stubbed and no AWS channel is configured: nothing leaves the test.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { getSystemConfigMock, noteMock } = vi.hoisted(() => ({ getSystemConfigMock: vi.fn(), noteMock: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: getSystemConfigMock }));
vi.mock('./pagingHealth.service.js', () => ({ notePageDelivery: noteMock }));

const fetchMock = vi.fn();
const PHONE = '+18015550142';

async function load(opts: { imessage?: boolean; phone?: boolean }) {
  vi.resetModules();
  delete process.env.IMESSAGE_API_KEY;
  delete process.env.CRISIS_SMS_AWS_REGION;
  delete process.env.CRISIS_SMS_ORIGINATION_IDENTITY;
  delete process.env.CRISIS_ALERT_PHONE;
  if (opts.imessage) process.env.IMESSAGE_API_KEY = 'test-key';
  if (opts.phone) process.env.CRISIS_ALERT_PHONE = PHONE;
  return await import('./crisisAlert.service.js');
}
const noted = async () => {
  await vi.waitFor(() => expect(noteMock).toHaveBeenCalled());
  return noteMock.mock.calls[0][0];
};

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
  getSystemConfigMock.mockReset().mockResolvedValue({});
  noteMock.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetchMock);
  (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.IMESSAGE_API_KEY;
  delete process.env.CRISIS_ALERT_PHONE;
});

describe('describePagingTarget', () => {
  it('says what the send path would do, without sending and without the number', async () => {
    const m = await load({ imessage: true, phone: true });
    const target = await m.describePagingTarget();
    expect(target).toEqual({ enabled: true, hasPhone: true, channels: { imessage: true, aws_sms: false } });
    expect(JSON.stringify(target)).not.toContain('555');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports the admin switch, a missing phone and missing channels', async () => {
    const m = await load({});
    expect(await m.describePagingTarget()).toEqual({
      enabled: true,
      hasPhone: false,
      channels: { imessage: false, aws_sms: false },
    });
    getSystemConfigMock.mockResolvedValue({ crisis_alert: { enabled: false, phone: PHONE } });
    expect(await m.describePagingTarget()).toMatchObject({ enabled: false, hasPhone: true });
  });
});

describe('every page is reported to paging health', () => {
  it('a delivered page', async () => {
    const m = await load({ imessage: true, phone: true });
    const delivery = await m.sendCrisisAlertDetailed('test page');
    expect(delivery.delivered).toBe(true);
    expect(await noted()).toMatchObject({
      delivered: true,
      skipped: null,
      channels: [{ channel: 'imessage', ok: true }],
    });
  });

  it('a page every channel refused', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502 });
    const m = await load({ imessage: true, phone: true });
    await m.sendCrisisAlertDetailed('test page');
    expect(await noted()).toMatchObject({
      delivered: false,
      skipped: null,
      channels: [{ channel: 'imessage', ok: false, error: 'http_502' }],
    });
  });

  it('a page skipped because nothing is configured, which used to be a warning line only', async () => {
    const m = await load({});
    expect(await m.sendCrisisAlertDetailed('test page')).toEqual({
      delivered: false,
      skipped: 'not_configured',
      channels: [],
    });
    expect(await noted()).toEqual({ delivered: false, skipped: 'not_configured', channels: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a page skipped because paging is switched off', async () => {
    getSystemConfigMock.mockResolvedValue({ crisis_alert: { enabled: false, phone: PHONE } });
    const m = await load({ imessage: true, phone: true });
    await m.sendCrisisAlertDetailed('test page');
    expect(await noted()).toMatchObject({ skipped: 'disabled' });
  });

  it('a health module that fails cannot fail or delay the page', async () => {
    noteMock.mockRejectedValue(new Error('health down'));
    const m = await load({ imessage: true, phone: true });
    expect((await m.sendCrisisAlertDetailed('test page')).delivered).toBe(true);
  });
});
