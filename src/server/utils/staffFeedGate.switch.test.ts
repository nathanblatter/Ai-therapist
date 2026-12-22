// The live feed's reading of the researcher redaction gate switch, as it runs
// outside the test environment: never awaited by an emit, and a value read as
// on survives failed reads. Since harness wave 3 the feed answers from the
// safety switch substrate (utils/safetySwitches.ts), the same memory the
// transcript route's reader answers from; it no longer keeps a copy of its
// own that it re-reads.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../db/index.js', () => ({ getMonitoringDuty: vi.fn(), getSessionGateStates: vi.fn() }));
vi.mock('../services/sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('../services/healthAlert.service.js', () => ({
  raiseComponentDegraded: vi.fn(() => true),
  clearComponentDegraded: vi.fn(() => true),
}));

type Feed = typeof import('./staffFeedGate.js');
type Switches = typeof import('./safetySwitches.js');
let feed: Feed;
let switches: Switches;

/** The database: the gate row, and whether it answers. */
const database = { enabled: false as boolean | null, down: false, hang: false, reads: 0 };
const loader = async (keys: readonly string[]) => {
  database.reads++;
  if (database.hang) return new Promise<Map<string, unknown>>(() => undefined);
  if (database.down) throw new Error('db down');
  const rows = new Map<string, unknown>();
  if (database.enabled !== null && keys.includes('researcher_redaction_gate')) {
    rows.set('researcher_redaction_gate', { enabled: database.enabled });
  }
  return rows;
};

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
  Object.assign(database, { enabled: false, down: false, hang: false, reads: 0 });
  switches = await import('./safetySwitches.js');
  switches._configureSafetySwitchesForTests({ loader });
  feed = await import('./staffFeedGate.js');
});
afterEach(() => {
  switches._resetSafetySwitchesForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('the switch as the live feed reads it', () => {
  it('never read (the database does not answer): off, and asking neither waits nor reads on its own path', () => {
    database.hang = true;
    expect(feed.staffFeedGateOn()).toBe(false);
    expect(feed.staffFeedGateOn()).toBe(false);
    // The first question started the one background read; the second added none.
    expect(database.reads).toBe(1);
  });

  it('read before the server listens: on from the first emit', async () => {
    database.enabled = true;
    await switches.bootSafetySwitches();
    expect(feed.staffFeedGateOn()).toBe(true);
    expect(database.reads).toBe(1);
  });

  it('primeStaffFeedGate in a process that has not booted the switches waits for the one boot read', async () => {
    database.enabled = true;
    await feed.primeStaffFeedGate();
    expect(feed.staffFeedGateOn()).toBe(true);
    expect(database.reads).toBe(1);
  });

  it('a change is picked up by the background refresh within GATE_REFRESH_MS, with no read made by the question', async () => {
    await switches.bootSafetySwitches();
    expect(feed.staffFeedGateOn()).toBe(false);
    database.enabled = true;
    const reads = database.reads;
    expect(feed.staffFeedGateOn()).toBe(false); // the old value now; the refresh is behind it
    expect(database.reads).toBe(reads);
    await vi.advanceTimersByTimeAsync(feed.GATE_REFRESH_MS + 1);
    expect(feed.staffFeedGateOn()).toBe(true);
  });

  it('read as on, then the database stops answering: stays on, however long', async () => {
    database.enabled = true;
    await switches.bootSafetySwitches();
    database.down = true;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(feed.staffFeedGateOn()).toBe(true);
  });

  it('agrees with the transcript route reader, which answers from the same memory', async () => {
    const { researcherRedactionGateEnabled } = await import('../services/researcherRedactionGate.service.js');
    await switches.bootSafetySwitches();
    for (const enabled of [true, false]) {
      database.enabled = enabled;
      // As an admin save does: one more read after any read in flight.
      await switches.refreshSafetySwitches({ afterChange: true });
      expect(feed.staffFeedGateOn()).toBe(enabled);
      expect(await researcherRedactionGateEnabled()).toBe(enabled);
    }
  });
});
