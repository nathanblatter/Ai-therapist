// db/sessionTrace.queries.ts with a mocked pool: what a database without the
// newer tables answers (the trace must say "not recorded", never "none"), and
// the crisis card record never throwing into the crisis path. The SQL itself
// runs in sessionTrace.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../config/db.js', () => ({ pool: { query } }));

import {
  getTraceCrisisCards,
  getTraceIntegrityEvents,
  getTraceRiskRows,
  insertCrisisResourceEmit,
  _resetCrisisResourceEmitLogForTests,
} from './sessionTrace.queries.js';

const missingTable = Object.assign(new Error('relation "crisis_resource_emits" does not exist'), { code: '42P01' });
const emit = {
  sessionId: 'live_1',
  reason: 'high_risk',
  severity: 'high',
  riskScore: 88,
  delivery: 'room_emit',
} as const;

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  _resetCrisisResourceEmitLogForTests();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  vi.useRealTimers();
});

describe('reads on a database without the table', () => {
  it('crisis cards (migration 149) and integrity events (141) answer null: not recorded', async () => {
    query.mockRejectedValue(missingTable);
    expect(await getTraceCrisisCards(['s'])).toBeNull();
    expect(await getTraceIntegrityEvents(['s'])).toBeNull();
  });

  it('any other failure is thrown, so the trace says the record could not be read', async () => {
    query.mockRejectedValue(new Error('connection terminated'));
    await expect(getTraceCrisisCards(['s'])).rejects.toThrow('connection terminated');
    await expect(getTraceIntegrityEvents(['s'])).rejects.toThrow('connection terminated');
    await expect(getTraceRiskRows(['s'])).rejects.toThrow('connection terminated');
  });

  it('risk rows read the assessment status through to_jsonb, so a database without the column still answers', async () => {
    query.mockResolvedValue({ rows: [] });
    await getTraceRiskRows(['a', 'b']);
    expect(query.mock.calls[0][0]).toContain("to_jsonb(r)->>'assessment_status'");
    expect(query.mock.calls[0][1]).toEqual([['a', 'b']]);
  });
});

describe('insertCrisisResourceEmit', () => {
  it('writes the card as it was sent', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    expect(await insertCrisisResourceEmit(emit)).toBe(true);
    expect(query.mock.calls[0][1]).toEqual(['live_1', 'high_risk', 'high', 88, 'room_emit']);
  });

  it('without migration 149: false, never a throw, and one loud line a minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    query.mockRejectedValue(missingTable);
    expect(await insertCrisisResourceEmit(emit)).toBe(false);
    expect(await insertCrisisResourceEmit(emit)).toBe(false);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('migration 149');
    expect(String(errors.mock.calls[0][0])).toContain('The card itself was sent');
    vi.setSystemTime(new Date('2026-12-22T08:01:01Z'));
    expect(await insertCrisisResourceEmit(emit)).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('a card with an id (migration 153) is written with it', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    expect(await insertCrisisResourceEmit({ ...emit, emitKey: '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11' })).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('emit_key');
    expect(query.mock.calls[0][1]).toEqual([
      'live_1',
      'high_risk',
      'high',
      88,
      'room_emit',
      '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11',
    ]);
  });

  it('without migration 153: the SEND is still recorded as migration 149 knew it, and the gap is said loudly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    const missingColumn = Object.assign(new Error('column "emit_key" does not exist'), { code: '42703' });
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('emit_key')) throw missingColumn;
      return { rowCount: 1 };
    });
    const withKey = { ...emit, emitKey: '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11' };
    expect(await insertCrisisResourceEmit(withKey)).toBe(true);
    expect(await insertCrisisResourceEmit(withKey)).toBe(true);
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[1][0]).not.toContain('emit_key');
    expect(query.mock.calls[1][1]).toEqual(['live_1', 'high_risk', 'high', 88, 'room_emit']);
    expect(errors).toHaveBeenCalledTimes(1); // one line a minute
    expect(String(errors.mock.calls[0][0])).toContain(
      'whether the crisis card was SHOWN is NOT RECORDED: migration 153',
    );
    vi.setSystemTime(new Date('2026-12-22T08:01:01Z'));
    await insertCrisisResourceEmit(withKey);
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('any other failure: false, never a throw, logged every time', async () => {
    query.mockRejectedValue(new Error('deadlock detected'));
    expect(await insertCrisisResourceEmit(emit)).toBe(false);
    expect(await insertCrisisResourceEmit(emit)).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
  });
});
