import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createFeedOrder } from '../lib/staffFeedOrder';
import {
  SIDEBAND_FEED_GROUP,
  withSidebandConnected,
  withSidebandDisconnected,
  type SidebandConnection,
} from './sidebandConnections';

const connected = (callId: string) => ({ sessionId: 's1', callId, connectedAt: '2026-12-22T10:00:00.000Z' });
const disconnected = {
  sessionId: 's1',
  disconnectedAt: '2026-12-22T10:01:00.000Z',
  code: 1006,
  reason: '',
};
const late = (ageMs: number) => ({
  ...disconnected,
  feed_delivery: { late: true, alertId: 'a-1', at: '2026-12-22T10:01:00.000Z', ageMs },
});

/** The two handlers of LiveMonitoring.tsx: the guard, then the change. */
function screen() {
  const order = createFeedOrder();
  let list: SidebandConnection[] = [];
  return {
    connect: (data: ReturnType<typeof connected>, now: number) => {
      if (order.accept(SIDEBAND_FEED_GROUP, data.sessionId, data, now)) list = withSidebandConnected(list, data);
    },
    disconnect: (data: typeof disconnected, now: number) => {
      if (order.accept(SIDEBAND_FEED_GROUP, data.sessionId, data, now)) list = withSidebandDisconnected(list, data);
    },
    status: () => list.map((c) => `${c.callId}:${c.status}`),
  };
}

describe('sideband connect and disconnect on the staff screens', () => {
  it('a late care-team copy of a disconnect does not undo the reconnect that followed it', () => {
    const s = screen();
    s.connect(connected('c1'), 1_000);
    // Dropped at t=60 s (the care-team lookup failed), back at t=65 s, told at t=80 s.
    s.connect(connected('c2'), 65_000);
    s.disconnect(late(20_000), 80_000);
    expect(s.status()).toEqual(['c2:connected']);
  });

  it('a late disconnect that nothing followed is shown', () => {
    const s = screen();
    s.connect(connected('c1'), 1_000);
    s.disconnect(late(20_000), 80_000);
    expect(s.status()).toEqual(['c1:disconnected']);
  });

  it('events sent when they happened are always applied, and a reconnect clears the disconnect', () => {
    const s = screen();
    s.connect(connected('c1'), 1_000);
    s.disconnect(disconnected, 60_000);
    expect(s.status()).toEqual(['c1:disconnected']);
    s.connect(connected('c2'), 65_000);
    expect(s.status()).toEqual(['c2:connected']);
  });

  it.each(['SessionDetail', 'LiveMonitoring'])('%s passes both events through the guard', (component) => {
    const source = readFileSync(new URL(`../components/${component}.tsx`, import.meta.url), 'utf8');
    for (const handler of ['handleSidebandConnected', 'handleSidebandDisconnected']) {
      const start = source.indexOf(`const ${handler} = (`);
      expect(start).toBeGreaterThan(-1);
      const body = source.slice(start, source.indexOf('\n    };\n', start) + 1 || undefined).slice(0, 700);
      const guard = body.indexOf('.accept(SIDEBAND_FEED_GROUP,');
      expect(guard).toBeGreaterThan(-1);
      expect(guard).toBeLessThan(body.indexOf('setSideband'));
    }
  });
});
