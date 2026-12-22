import { describe, it, expect } from 'vitest';
import { createFeedOrder } from './staffFeedOrder';

const minimal = (alertId: string) => ({
  sessionId: 's1',
  redaction_withheld: { fields: [], reason: 'organization_unknown', alertId, at: '2026-12-22T10:00:00.000Z' },
});
const late = (alertId: string, ageMs: number) => ({
  sessionId: 's1',
  feed_delivery: { late: true, alertId, at: '2026-12-22T10:00:00.000Z', ageMs },
});

describe('a late full event does not overwrite newer state', () => {
  it('flagged (reduced), unflagged, then the late full "flagged": dropped', () => {
    const order = createFeedOrder();
    expect(order.accept('crisis', 's1', minimal('a-1'), 1_000)).toBe(true);
    expect(order.accept('crisis', 's1', { sessionId: 's1' }, 5_000)).toBe(true); // unflagged
    expect(order.accept('crisis', 's1', late('a-1', 20_000), 21_000)).toBe(false);
  });

  it('the late copy of the alert still on screen is applied (it fills in the details)', () => {
    const order = createFeedOrder();
    expect(order.accept('crisis', 's1', minimal('a-1'), 1_000)).toBe(true);
    // Network jitter makes the computed time a little earlier than the alert's: still applied.
    expect(order.accept('crisis', 's1', late('a-1', 6_100), 7_000)).toBe(true);
    // And it does not move the state's time forward: a second late copy is still the same alert.
    expect(order.accept('crisis', 's1', late('a-1', 9_000), 10_000)).toBe(true);
  });

  it('a receiver that never saw the reduced alert (the care team) compares ages on its own clock', () => {
    const order = createFeedOrder();
    // Unflagged at t=5 s; a late "flagged" that happened at t=1 s arrives at t=21 s.
    expect(order.accept('crisis', 's1', { sessionId: 's1' }, 5_000)).toBe(true);
    expect(order.accept('crisis', 's1', late('a-9', 20_000), 21_000)).toBe(false);
    // A late event that happened AFTER the state held is applied.
    expect(order.accept('crisis', 's1', late('a-10', 1_000), 30_000)).toBe(true);
    // ...and is now the state: an older late copy loses to it.
    expect(order.accept('crisis', 's1', late('a-11', 10_000), 31_000)).toBe(false);
  });

  it('with nothing held the late copy is applied', () => {
    expect(createFeedOrder().accept('crisis', 's1', late('a-1', 20_000), 21_000)).toBe(true);
  });

  it('sessions and groups are independent', () => {
    const order = createFeedOrder();
    expect(order.accept('crisis', 's1', { sessionId: 's1' }, 5_000)).toBe(true);
    expect(order.accept('page', 's1', late('a-1', 20_000), 21_000)).toBe(true);
    expect(order.accept('crisis', 's2', late('a-2', 20_000), 21_000)).toBe(true);
  });

  it('an event sent when it happened is always applied', () => {
    const order = createFeedOrder();
    expect(order.accept('crisis', 's1', late('a-1', 0), 9_000)).toBe(true);
    expect(order.accept('crisis', 's1', { sessionId: 's1' }, 1_000)).toBe(true);
  });
});
