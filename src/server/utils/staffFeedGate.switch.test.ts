// The live feed's in-memory reading of the researcher redaction gate switch,
// as it runs outside the test environment: never awaited by an emit, off until
// first read, and a value read as on survives failed reads.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const reader = vi.hoisted(() => ({ researcherRedactionGateEnabled: vi.fn() }));
vi.mock('../services/researcherRedactionGate.service.js', () => reader);
vi.mock('../db/index.js', () => ({ getMonitoringDuty: vi.fn(), getSessionGateStates: vi.fn() }));
vi.mock('../services/sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));

type Feed = typeof import('./staffFeedGate.js');
let feed: Feed;
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ toFake: ['Date'] });
  feed = await import('./staffFeedGate.js');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('the switch as the live feed reads it', () => {
  it('never read: off, and asking starts a read without waiting for it', async () => {
    let answer: (v: boolean) => void = () => undefined;
    reader.researcherRedactionGateEnabled.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    expect(feed.staffFeedGateOn()).toBe(false);
    expect(feed.staffFeedGateOn()).toBe(false);
    expect(reader.researcherRedactionGateEnabled).toHaveBeenCalledTimes(1); // one read in flight
    answer(true);
    await flush();
    expect(feed.staffFeedGateOn()).toBe(true);
  });

  it('primed at boot: on as soon as the first read lands', async () => {
    reader.researcherRedactionGateEnabled.mockResolvedValue(true);
    await feed.primeStaffFeedGate();
    expect(feed.staffFeedGateOn()).toBe(true);
    expect(reader.researcherRedactionGateEnabled).toHaveBeenCalledTimes(1);
  });

  it('is re-read in the background every GATE_REFRESH_MS, and a change is picked up', async () => {
    reader.researcherRedactionGateEnabled.mockResolvedValue(false);
    await feed.primeStaffFeedGate();
    expect(feed.staffFeedGateOn()).toBe(false);
    expect(reader.researcherRedactionGateEnabled).toHaveBeenCalledTimes(1);

    reader.researcherRedactionGateEnabled.mockResolvedValue(true);
    vi.setSystemTime(Date.now() + feed.GATE_REFRESH_MS + 1);
    expect(feed.staffFeedGateOn()).toBe(false); // the old value now; the read is behind it
    await flush();
    expect(feed.staffFeedGateOn()).toBe(true);
    expect(reader.researcherRedactionGateEnabled).toHaveBeenCalledTimes(2);
  });

  it('read as on, then the reader throws: stays on', async () => {
    reader.researcherRedactionGateEnabled.mockResolvedValue(true);
    await feed.primeStaffFeedGate();
    reader.researcherRedactionGateEnabled.mockRejectedValue(new Error('boom'));
    vi.setSystemTime(Date.now() + feed.GATE_REFRESH_MS + 1);
    feed.staffFeedGateOn();
    await flush();
    expect(feed.staffFeedGateOn()).toBe(true);
  });
});
