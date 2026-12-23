// ai-therapist-510: an instance that is told to stop offers its calls, goes on
// monitoring them until another one beats, and only then lets go.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  held: [] as string[],
  lost: [] as string[],
  opening: false,
  letGo: vi.fn(),
  settled: vi.fn(async () => undefined),
  stop: vi.fn(),
  read: vi.fn(),
  release: vi.fn(),
  beat: vi.fn(),
  missing: false,
  owe: vi.fn(async () => undefined),
}));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: {
    callsToHandOver: () => ({ held: [...h.held], lost: [...h.lost], opening: h.opening }),
    letGo: h.letGo,
    turnsSettled: h.settled,
  },
}));
vi.mock('./sidebandGapWatch.service.js', () => ({ stopSidebandGapWatch: h.stop }));
vi.mock('../utils/instanceId.js', () => ({ INSTANCE: 'old' }));
vi.mock('../db/harnessState.queries.js', () => ({
  harnessStateKnownMissing: () => h.missing,
  beatSidebandWatch: h.beat,
}));
vi.mock('../db/sidebandHandover.queries.js', async (original) => ({
  isHandoverMark: (await original<typeof import('../db/sidebandHandover.queries.js')>()).isHandoverMark,
  readSidebandHolders: h.read,
  releaseSidebands: h.release,
}));
vi.mock('./crisisPaging.service.js', () => ({ owePagesInFlight: h.owe }));
vi.mock('../config/db.js', () => ({ pool: {} }));

import { trackBackground, trackTurn } from '../utils/backgroundWork.js';
import {
  _resetSidebandHandoverForTests,
  attachOrRefuse,
  beginVoiceStart,
  EXIT_MS,
  handOverSidebands,
  installSidebandHandover,
  isHandingOver,
  LISTEN_MS,
  OWE_MS,
} from './sidebandHandover.service.js';

/** seen_by of each call's row. */
let rows: Record<string, { by: string; age: number }>;
let from = 0;
const run = () => {
  from = Date.now();
  let endedAfter: number | null = null;
  void handOverSidebands().then(() => {
    endedAfter = Date.now() - from;
  });
  return () => endedAfter;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  _resetSidebandHandoverForTests();
  Object.assign(h, { held: ['a'], lost: [], opening: false, missing: false });
  rows = { a: { by: 'old', age: 100 } };
  h.settled.mockResolvedValue(undefined);
  h.letGo.mockImplementation((id: string) => {
    h.held = h.held.filter((x) => x !== id);
  });
  h.read.mockImplementation(async (ids: string[]) =>
    ids.filter((id) => rows[id]).map((id) => ({ session_id: id, seen_by: rows[id].by, age_ms: rows[id].age })),
  );
  h.release.mockResolvedValue(undefined);
  h.beat.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe('handing over the voice calls of an instance that stops', () => {
  it('holds a call while it is only offered or claimed, and lets go once another instance beats', async () => {
    const ended = run();
    await vi.advanceTimersByTimeAsync(500);
    expect(isHandingOver()).toBe(true);
    expect(h.stop).toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledWith({ held: ['a'], lost: [], opening: false }, 'old', expect.any(Number));
    for (const by of ['released:old', 'reattach:1790000000:new']) {
      rows.a = { by, age: 100 };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.letGo).not.toHaveBeenCalled();
    }
    rows.a = { by: 'new', age: 100 };
    await vi.advanceTimersByTimeAsync(300);
    expect(h.letGo).toHaveBeenCalledExactlyOnceWith('a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended()).toBeLessThan(4_000);
  });

  it('a beat of another instance that is no longer recent is not one that monitors the call', async () => {
    rows.a = { by: 'new', age: 16_000 };
    run();
    await vi.advanceTimersByTimeAsync(LISTEN_MS - 500);
    expect(h.letGo).not.toHaveBeenCalled();
  });

  it.each([
    ['nobody takes it', () => undefined],
    ['the database fails', () => h.read.mockRejectedValue(new Error('down'))],
    ['the database does not answer', () => h.read.mockReturnValue(new Promise(() => undefined))],
  ])('%s: it is monitored until LISTEN_MS, and its last words are waited for until EXIT_MS', async (_name, given) => {
    given();
    h.settled.mockReturnValue(new Promise(() => undefined));
    const ended = run();
    await vi.advanceTimersByTimeAsync(LISTEN_MS - 10);
    expect(h.letGo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(h.letGo).toHaveBeenCalledExactlyOnceWith('a');
    await vi.advanceTimersByTimeAsync(EXIT_MS);
    expect(ended()).toBeLessThanOrEqual(EXIT_MS + 10);
    expect(ended()).toBeGreaterThan(LISTEN_MS);
  });

  it('with no call it ends at once, and without migration 154 too', async () => {
    h.held = [];
    let ended = run();
    await vi.advanceTimersByTimeAsync(100);
    expect(ended()).toBeLessThanOrEqual(100);
    _resetSidebandHandoverForTests();
    h.held = ['a'];
    h.missing = true;
    ended = run();
    await vi.advanceTimersByTimeAsync(600);
    expect(ended()).toBeLessThanOrEqual(600);
    expect(h.release).not.toHaveBeenCalled();
  });

  it('a call that has no row gets one; one that cannot have one (demo, red-team) is not waited for', async () => {
    rows = {};
    const ended = run();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.beat).toHaveBeenCalledExactlyOnceWith(['a'], 'old');
    expect(ended()).toBeLessThan(1_500);
  });

  it('a call that is still opening is waited for and handed over', async () => {
    Object.assign(h, { held: [], opening: true });
    const ended = run();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended()).toBeNull();
    Object.assign(h, { held: ['a'], opening: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.release).toHaveBeenLastCalledWith(expect.objectContaining({ held: ['a'] }), 'old', expect.any(Number));
  });

  it('the start command lets the signal through: npm signals the shell, which is replaced by the server', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    expect(scripts.start).toMatch(/^NODE_ENV=production exec node --import tsx /);
  });

  describe('a voice start that is under way at the signal', () => {
    /** Says how it ended; `attach` is when the call is monitored here. */
    const starting = (attachMs: number, id = 'new') => {
      const end = beginVoiceStart();
      let outcome: string | null = null;
      const attach = async () => {
        await new Promise((resolve) => setTimeout(resolve, attachMs));
        h.held = [...h.held, id];
      };
      void attachOrRefuse(id, attach)
        .then(
          () => (outcome = 'started'),
          () => (outcome = 'refused'),
        )
        .finally(end);
      return () => outcome;
    };
    beforeEach(() => {
      h.held = [];
      h.release.mockImplementation(async ({ held }: { held: string[] }) => {
        for (const id of held) if (rows[id]) rows[id].by = 'released:old';
      });
    });

    it('none begins after the signal', () => {
      run();
      expect(beginVoiceStart()).toBeNull();
    });

    it('is started only once its row says that others may take it, and the offers go on until then', async () => {
      const outcome = starting(2_000);
      const ended = run();
      await vi.advanceTimersByTimeAsync(1_900);
      expect(ended()).toBeNull();
      // Attached, and nobody can know of it yet.
      await vi.advanceTimersByTimeAsync(600);
      expect(outcome()).toBeNull();
      rows.new = { by: 'old', age: 10 };
      await vi.advanceTimersByTimeAsync(700);
      expect(outcome()).toBe('started');
      expect(h.letGo).not.toHaveBeenCalled();
    });

    it.each([
      ['attached too late', 6_000, () => undefined],
      ['no row that others can read', 100, () => undefined],
      ['the database fails', 100, () => h.read.mockRejectedValue(new Error('down'))],
      ['migration 154 is not there', 100, () => (h.missing = true)],
    ])('is refused in time for the call to be ended: %s', async (_name, attachMs, given) => {
      given();
      const outcome = starting(attachMs);
      const ended = run();
      await vi.advanceTimersByTimeAsync(LISTEN_MS + 200);
      expect(outcome()).toBe('refused');
      await vi.advanceTimersByTimeAsync(EXIT_MS);
      expect(ended()).toBeLessThanOrEqual(EXIT_MS + 10);
    });

    it('a process that goes on running waits for the attach and nothing else', async () => {
      const outcome = starting(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(outcome()).toBe('started');
    });
  });

  describe('work that is under way, with no voice call', () => {
    const after = (ms: number, then?: () => void) =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          then?.();
          resolve();
        }, ms),
      );
    beforeEach(() => {
      h.held = [];
    });

    it('a turn, the page it starts and what follows from that are all finished first', async () => {
      trackTurn(after(1_000, () => trackBackground(after(2_000, () => trackBackground(after(500))))));
      const ended = run();
      await vi.advanceTimersByTimeAsync(3_490);
      expect(ended()).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(ended()).toBeGreaterThanOrEqual(3_500);
      expect(h.owe).not.toHaveBeenCalled();
    });

    it('work that keeps coming does not hold the process beyond the limit; pages are written down before it', async () => {
      let going = true;
      const again = () => void (going && trackBackground(after(300, again)));
      again();
      const ended = run();
      await vi.advanceTimersByTimeAsync(OWE_MS - 100);
      expect(h.owe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(h.owe).toHaveBeenCalledOnce();
      expect(ended()).toBeNull();
      await vi.advanceTimersByTimeAsync(EXIT_MS - OWE_MS);
      expect(ended()).toBeLessThanOrEqual(EXIT_MS + 10);
      going = false;
      await vi.advanceTimersByTimeAsync(1_000);
    });

    it('a second signal does not end a process that is finishing', async () => {
      const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
      const before = process.listeners('SIGTERM');
      installSidebandHandover();
      try {
        trackBackground(after(1_000));
        process.emit('SIGTERM');
        await vi.advanceTimersByTimeAsync(30);
        // Still listened to: without a listener the signal's default ends the process.
        expect(process.listenerCount('SIGTERM')).toBe(before.length + 1);
        process.emit('SIGTERM');
        await vi.advanceTimersByTimeAsync(900);
        expect(exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(300);
        expect(exit).toHaveBeenCalledWith(0);
      } finally {
        await vi.advanceTimersByTimeAsync(EXIT_MS);
        for (const l of process.listeners('SIGTERM')) if (!before.includes(l)) process.removeListener('SIGTERM', l);
        exit.mockRestore();
      }
    });
  });
});
