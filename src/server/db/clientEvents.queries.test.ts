// The ops panel's "client errors" list does not count the video prototype's
// camera-grant rows (kind video_grant_*), which share the client_events table
// and are a record, not errors.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: m.query } }));

import { getClientEventStats, insertClientEvent } from './clientEvents.queries.js';
import { VIDEO_GRANT_EVENTS, videoGrantEventKind } from '../../shared/videoPrototype.js';

beforeEach(() => {
  m.query.mockReset().mockResolvedValue({ rows: [] });
});

describe('getClientEventStats', () => {
  it('leaves out every camera-grant kind, by exact name, in the WHERE clause', async () => {
    const rows = [{ kind: 'webrtc_failed', count: 3, last_seen: new Date(0) }];
    m.query.mockResolvedValue({ rows });
    expect(await getClientEventStats(7)).toBe(rows);
    const [sql, params] = m.query.mock.calls[0] as [string, unknown[]];
    expect(sql.replace(/\s+/g, ' ')).toContain(
      'WHERE created_at >= NOW() - make_interval(days => $1) AND NOT (kind = ANY($2::text[])) GROUP BY kind',
    );
    expect(params[0]).toBe(7);
    expect(params[1]).toEqual([
      'video_grant_offered',
      'video_grant_accepted',
      'video_grant_declined',
      'video_grant_started',
      'video_grant_stopped',
    ]);
    // Every kind the grant record can write is in the excluded list.
    for (const event of VIDEO_GRANT_EVENTS) expect(params[1]).toContain(videoGrantEventKind(event));
  });

  it('the grant rows are still written as before: the filter is on the read only', async () => {
    await insertClientEvent({ sessionId: 's1', userId: 7, kind: 'video_grant_started', detail: null });
    const [sql, params] = m.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO client_events');
    expect(params).toEqual(['s1', 7, 'video_grant_started', null, null]);
  });
});
