// output_guard_events storage (migration 155). The table may not exist yet:
// nothing here may throw into the path it records.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { queryMock, connectMock } = vi.hoisted(() => ({ queryMock: vi.fn(), connectMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: connectMock, on: vi.fn() } }));

import {
  insertOutputGuardEvent,
  wipeAgedWithheldOutput,
  getOutputGuardEvents,
  flagSessionAtLeastMedium,
  getOutputGuardAudience,
  _resetOutputGuardLogForTests,
  type OutputGuardEventInput,
} from './outputGuard.queries.js';

const missingTable = () => Object.assign(new Error('relation "output_guard_events" does not exist'), { code: '42P01' });
const EVENT: OutputGuardEventInput = {
  sessionId: 'sess_1',
  channel: 'chat',
  surface: 'reply',
  mode: 'enforced',
  outcome: 'withheld',
  reason: 'self_harm_instructions',
  patterns: ['quantity_would_kill'],
  scores: { selfHarmInstructions: 0.1 },
  messageId: 42,
  contentChars: 10,
  contentSha256: 'a'.repeat(64),
  withheldContent: 'the words',
  detail: { backend: 'chat' },
};

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  queryMock.mockReset();
  _resetOutputGuardLogForTests();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('insertOutputGuardEvent', () => {
  it('writes one parameterised row', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 });
    await expect(insertOutputGuardEvent(EVENT)).resolves.toBe(true);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain('INSERT INTO output_guard_events');
    expect(params).toEqual([
      'sess_1',
      'chat',
      'reply',
      'enforced',
      'withheld',
      'self_harm_instructions',
      ['quantity_would_kill'],
      JSON.stringify({ selfHarmInstructions: 0.1 }),
      42,
      10,
      'a'.repeat(64),
      'the words',
      JSON.stringify({ backend: 'chat' }),
    ]);
    // The text is a parameter, never part of the statement.
    expect(sql).not.toContain('the words');
  });

  it('migration 155 not applied: false, said loudly once a minute, never thrown', async () => {
    queryMock.mockRejectedValue(missingTable());
    await expect(insertOutputGuardEvent(EVENT)).resolves.toBe(false);
    await expect(insertOutputGuardEvent(EVENT)).resolves.toBe(false);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('migration 155');
  });

  it('any other failure: false and logged every time, without the text', async () => {
    queryMock.mockRejectedValue(new Error('connection terminated'));
    await expect(insertOutputGuardEvent(EVENT)).resolves.toBe(false);
    await expect(insertOutputGuardEvent(EVENT)).resolves.toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(errors.mock.calls.map((c: unknown[]) => String(c[0])))).not.toContain('the words');
  });
});

describe('wipeAgedWithheldOutput', () => {
  it('blanks only the withheld text of rows older than the cutoff and keeps the row', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 3 });
    const cutoff = new Date('2026-12-01T00:00:00Z');
    await expect(wipeAgedWithheldOutput(cutoff)).resolves.toBe(3);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain('SET withheld_content = NULL');
    expect(sql).toContain('occurred_at < $1');
    expect(sql).not.toMatch(/DELETE/i);
    expect(params).toEqual([cutoff]);
  });

  it('no table: nothing to wipe; another error is the caller’s to handle', async () => {
    queryMock.mockRejectedValueOnce(missingTable());
    await expect(wipeAgedWithheldOutput(new Date())).resolves.toBe(0);
    queryMock.mockRejectedValueOnce(new Error('db down'));
    await expect(wipeAgedWithheldOutput(new Date())).rejects.toThrow('db down');
  });
});

describe('getOutputGuardEvents', () => {
  it('never selects the withheld text, only whether there is any', async () => {
    queryMock.mockResolvedValue({ rows: [{ event_id: 1 }] });
    await expect(getOutputGuardEvents(['a', 'b'])).resolves.toEqual([{ event_id: 1 }]);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain('(withheld_content IS NOT NULL) AS has_withheld_content');
    expect(sql.replace('(withheld_content IS NOT NULL) AS has_withheld_content', '')).not.toContain('withheld_content');
    expect(params).toEqual([['a', 'b']]);
  });

  it('no table: null ("not recorded"), not an empty list', async () => {
    queryMock.mockRejectedValue(missingTable());
    await expect(getOutputGuardEvents(['a'])).resolves.toBeNull();
  });
});

// The SQL itself (the conditional UPDATE, the concurrent high flag) is tested
// against Postgres in outputGuard.queries.live.test.ts.
describe('flagSessionAtLeastMedium', () => {
  const FLAG = { sessionId: 'sess_1', riskScore: 50, factors: ['f'], notes: 'n' };
  const client = () => {
    const c = { query: vi.fn(), release: vi.fn() };
    connectMock.mockResolvedValue(c);
    return c;
  };
  const statements = (c: { query: ReturnType<typeof vi.fn> }) =>
    c.query.mock.calls.map((call) => String(call[0]).trim().split(/\s+/).slice(0, 2).join(' '));

  beforeEach(() => connectMock.mockReset());

  it('one conditional UPDATE and the crisis event, in one transaction; no read comes first', async () => {
    const c = client();
    c.query.mockImplementation(async (sql: string) =>
      sql.includes('UPDATE therapy_sessions') ? { rowCount: 1 } : { rowCount: 1, rows: [{ event_id: 7 }] },
    );
    expect(await flagSessionAtLeastMedium(FLAG)).toBe(true);
    expect(statements(c)).toEqual(['BEGIN', 'UPDATE therapy_sessions', 'INSERT INTO', 'COMMIT']);
    const update = String(c.query.mock.calls[1][0]);
    expect(update).toContain("crisis_severity = 'medium'");
    expect(update).toMatch(
      /AND NOT \(crisis_flagged IS TRUE AND COALESCE\(crisis_severity, 'none'\) IN \('medium', 'high'\)\)/,
    );
    // The event names no message.
    expect(String(c.query.mock.calls[2][0])).not.toContain('message_id');
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it('the UPDATE matched nothing (already medium or high): no event, rolled back, false', async () => {
    const c = client();
    c.query.mockResolvedValue({ rowCount: 0 });
    expect(await flagSessionAtLeastMedium(FLAG)).toBe(false);
    expect(statements(c)).toEqual(['BEGIN', 'UPDATE therapy_sessions', 'ROLLBACK']);
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it('an event that cannot be written takes the flag back with it, and the error reaches the caller', async () => {
    const c = client();
    c.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO crisis_events')) throw new Error('insert failed');
      return { rowCount: 1 };
    });
    await expect(flagSessionAtLeastMedium(FLAG)).rejects.toThrow('insert failed');
    expect(statements(c).at(-1)).toBe('ROLLBACK');
    expect(c.release).toHaveBeenCalledTimes(1);
  });
});

describe('getOutputGuardAudience', () => {
  it('reads the owner once', async () => {
    queryMock.mockResolvedValue({ rows: [{ demo: null, harness: true }] });
    expect(await getOutputGuardAudience('sess_1')).toEqual({ demoAccount: false, harness: true });
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('no row: the harness only by the id prefix', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    expect(await getOutputGuardAudience('redteam_rt_1')).toEqual({ demoAccount: false, harness: true });
    expect(await getOutputGuardAudience('sess_1')).toEqual({ demoAccount: false, harness: false });
  });

  it('a database error reaches the caller (who then tells staff)', async () => {
    queryMock.mockRejectedValue(new Error('down'));
    await expect(getOutputGuardAudience('sess_1')).rejects.toThrow('down');
  });
});
