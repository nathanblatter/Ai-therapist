// Shape of the page-delivery read for the health strip (PRD S3): times,
// delivered or not, channel error codes. Nothing about the session.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));

import { getRecentPageDeliveries } from './pagingHealth.queries.js';

beforeEach(() => queryMock.mockReset());

describe('getRecentPageDeliveries', () => {
  it('asks only for attempted pages since the cutoff, newest first, selecting no session column', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    const since = new Date('2026-11-22T00:00:00Z');
    await getRecentPageDeliveries(since, 7);
    const [sql, params] = queryMock.mock.calls[0];
    expect(params).toEqual([since, 7]);
    expect(sql).toMatch(/action_type = 'crisis_sms_alert'/);
    expect(sql).toMatch(/channelsSkipped/);
    expect(sql).toMatch(/ORDER BY ia\.performed_at DESC/);
    const selected = sql.slice(0, sql.indexOf('FROM'));
    expect(selected).not.toMatch(/session_id|summary|risk/i);
  });

  it('maps rows to time, delivered and failed channels, tolerating malformed channel data', async () => {
    queryMock.mockResolvedValue({
      rows: [
        {
          performed_at: new Date('2026-12-20T10:00:00Z'),
          delivered: true,
          channels: [
            { channel: 'imessage', ok: true, error: null },
            { channel: 'aws_sms', ok: false, error: 'ThrottlingException' },
          ],
        },
        { performed_at: '2026-12-19T10:00:00Z', delivered: false, channels: [{ channel: 'imessage', ok: false }] },
        { performed_at: new Date('2026-12-18T10:00:00Z'), delivered: null, channels: 'nonsense' },
        { performed_at: new Date('2026-12-17T10:00:00Z'), delivered: false, channels: [null, { ok: false }, 3] },
      ],
    });
    expect(await getRecentPageDeliveries(new Date(0))).toEqual([
      { at: new Date('2026-12-20T10:00:00Z'), delivered: true, failedChannels: ['aws_sms:ThrottlingException'] },
      { at: new Date('2026-12-19T10:00:00Z'), delivered: false, failedChannels: ['imessage:error'] },
      { at: new Date('2026-12-18T10:00:00Z'), delivered: false, failedChannels: [] },
      { at: new Date('2026-12-17T10:00:00Z'), delivered: false, failedChannels: [] },
    ]);
  });
});
