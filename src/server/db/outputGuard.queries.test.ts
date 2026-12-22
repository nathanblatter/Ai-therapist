// output_guard_events storage (migration 155). The table may not exist yet:
// nothing here may throw into the path it records.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: vi.fn(), on: vi.fn() } }));

import {
  insertOutputGuardEvent,
  wipeAgedWithheldOutput,
  getOutputGuardEvents,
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
  reason: 'pattern',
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
      'pattern',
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
