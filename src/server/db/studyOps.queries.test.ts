import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({
  pool: { query: queryMock, connect: vi.fn(), on: vi.fn() },
}));

import {
  getStudyOpsSummary,
  createDeviation,
  updateDeviation,
  deleteDeviation,
  listDeviations,
  deviationSessionInOrg,
  DeviationScopeUnavailableError,
  scanForDeviations,
} from './studyOps.queries.js';

const PROTOCOL = {
  enrollment_target: 40,
  expected_sessions_per_participant: 4,
  study_start: null,
  study_end: null,
  arm_imbalance_threshold: 0.15,
};

function routeBy(handlers: { match: RegExp; rows: unknown[] }[]) {
  queryMock.mockImplementation((sqlArg: unknown) => {
    const sql = typeof sqlArg === 'string' ? sqlArg : '';
    if (sql.includes('FROM system_config WHERE config_key')) {
      return Promise.resolve({ rows: [{ config_key: 'study_protocol', config_value: PROTOCOL }] });
    }
    for (const h of handlers) if (h.match.test(sql)) return Promise.resolve({ rows: h.rows });
    return Promise.resolve({ rows: [] });
  });
}

beforeEach(() => queryMock.mockReset());

describe('getStudyOpsSummary', () => {
  it('returns zeroed, NaN-free shapes on an empty DB', async () => {
    routeBy([]);
    const s = await getStudyOpsSummary();
    expect(s.enrollment.enrolled_participants).toBe(0);
    expect(s.arm_balance.imbalance).toBeNull();
    expect(s.arm_balance.over_threshold).toBe(false);
    expect(s.sessions_per_participant.histogram).toEqual([]);
    expect(s.deviations.open).toBe(0);
  });

  it('computes arm imbalance and flags over-threshold', async () => {
    routeBy([
      { match: /proactive_offering IS TRUE/, rows: [{ arm_true: '8', arm_false: '2', arm_null: '1' }] },
      { match: /enrolled_participants/, rows: [{ enrolled_participants: '10', anonymous_sessions: '3' }] },
    ]);
    const s = await getStudyOpsSummary();
    expect(s.arm_balance.imbalance).toBeCloseTo(0.6, 5);
    expect(s.arm_balance.over_threshold).toBe(true);
    expect(s.enrollment.enrolled_participants).toBe(10);
  });

  it('handles the all-NULL arm case without dividing by zero', async () => {
    routeBy([{ match: /proactive_offering IS TRUE/, rows: [{ arm_true: '0', arm_false: '0', arm_null: '5' }] }]);
    const s = await getStudyOpsSummary();
    expect(s.arm_balance.imbalance).toBeNull();
    expect(s.arm_balance.over_threshold).toBe(false);
  });

  it('buckets sessions-per-participant against expectation', async () => {
    routeBy([
      {
        match: /GROUP BY n_sessions/,
        rows: [
          { n_sessions: '2', n_participants: '3' }, // below (expected 4)
          { n_sessions: '4', n_participants: '5' }, // at
          { n_sessions: '7', n_participants: '1' }, // above
        ],
      },
    ]);
    const s = await getStudyOpsSummary();
    expect(s.sessions_per_participant.below_expected).toBe(3);
    expect(s.sessions_per_participant.at_expected).toBe(5);
    expect(s.sessions_per_participant.above_expected).toBe(1);
  });
});

describe('deviation CRUD is organisation-scoped (migration 157, harness audit row 12)', () => {
  const noColumn = () => Object.assign(new Error('column "organization_id" does not exist'), { code: '42703' });
  const sqlOf = (n: number) => String(queryMock.mock.calls[n][0]);
  const paramsOf = (n: number) => queryMock.mock.calls[n][1] as unknown[];

  it('createDeviation inserts a manual row stamped with the caller organisation', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ deviation_id: 1, source: 'manual', category: 'procedure' }] });
    const row = await createDeviation({
      category: 'procedure',
      description: 'x',
      created_by: 'alice',
      organization_id: 7,
    });
    expect(row.deviation_id).toBe(1);
    expect(sqlOf(0)).toContain('INSERT INTO protocol_deviations');
    expect(sqlOf(0)).toContain('organization_id)');
    expect(paramsOf(0)).toContain('alice');
    expect(paramsOf(0)[6]).toBe(7);
  });

  it('listDeviations reads only the caller organisation', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ deviation_id: 3 }] });
    expect(await listDeviations(7, 'open', 50)).toEqual([{ deviation_id: 3 }]);
    expect(sqlOf(0)).toContain('WHERE organization_id = $2');
    expect(paramsOf(0)).toEqual([50, 7]);
  });

  it('updateDeviation stamps resolved_by/at when moving to resolved, and only inside the organisation', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ deviation_id: 1, status: 'resolved', resolved_by: 'bob' }] });
    await updateDeviation(7, 1, { status: 'resolved' }, 'bob');
    expect(sqlOf(0)).toContain('resolved_by =');
    expect(sqlOf(0)).toContain('resolved_at = CURRENT_TIMESTAMP');
    expect(sqlOf(0)).toMatch(/WHERE deviation_id = \$3 AND organization_id = \$4/);
    expect(paramsOf(0)).toEqual(['resolved', 'bob', 1, 7]);
  });

  it("updateDeviation on another organisation's row changes nothing and answers null", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    expect(await updateDeviation(8, 1, { severity: 'major' }, 'eve')).toBeNull();
    // An empty patch is a scoped read, not an unscoped one.
    queryMock.mockResolvedValueOnce({ rows: [] });
    expect(await updateDeviation(8, 1, {}, 'eve')).toBeNull();
    expect(sqlOf(1)).toContain('WHERE deviation_id = $1 AND organization_id = $2');
  });

  it('deleteDeviation refuses auto rows (WHERE source = manual) and reports no-op', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 0 });
    const ok = await deleteDeviation(7, 99);
    expect(ok).toBe(false);
    expect(sqlOf(0)).toContain("source = 'manual'");
    expect(sqlOf(0)).toContain('AND organization_id = $2');
    expect(paramsOf(0)).toEqual([99, 7]);
  });

  it('deleteDeviation returns true when a manual row is removed', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    expect(await deleteDeviation(7, 5)).toBe(true);
  });

  it('deviationSessionInOrg: the owner organisation, an anonymous session counted as the study organisation', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    expect(await deviationSessionInOrg(7, 's1')).toBe(true);
    expect(sqlOf(0)).toContain(
      "COALESCE(u.organization_id, (SELECT org_id FROM organizations WHERE slug = 'irb-study')) = $2",
    );
    expect(paramsOf(0)).toEqual(['s1', 7]);
    queryMock.mockResolvedValueOnce({ rows: [] });
    expect(await deviationSessionInOrg(7, 'other-org-session')).toBe(false);
  });

  describe('before migration 157 (no organization_id column)', () => {
    /** First statement fails with 42703; the organisation lookup answers `studyOrgId`. */
    function withoutColumn(studyOrgId: number, legacy: unknown) {
      queryMock.mockImplementation((sqlArg: unknown) => {
        const sql = String(sqlArg);
        if (sql.includes("FROM organizations WHERE slug = 'irb-study'") && !sql.includes('protocol_deviations')) {
          return Promise.resolve({ rows: [{ org_id: studyOrgId }] });
        }
        if (sql.includes('organization_id')) return Promise.reject(noColumn());
        return Promise.resolve(legacy);
      });
    }

    it('the study organisation is served the table as it was', async () => {
      withoutColumn(1, { rows: [{ deviation_id: 9 }], rowCount: 1 });
      expect(await listDeviations(1, 'all')).toEqual([{ deviation_id: 9 }]);
      expect(await createDeviation({ category: 'c', description: 'd', created_by: 'a', organization_id: 1 })).toEqual({
        deviation_id: 9,
      });
      expect(await updateDeviation(1, 9, { status: 'acknowledged' }, 'a')).toEqual({ deviation_id: 9 });
      expect(await deleteDeviation(1, 9)).toBe(true);
    });

    it('any other organisation reads nothing and writes nothing: a missing column never widens', async () => {
      withoutColumn(1, { rows: [{ deviation_id: 9 }], rowCount: 1 });
      expect(await listDeviations(2, 'all')).toEqual([]);
      await expect(
        createDeviation({ category: 'c', description: 'd', created_by: 'a', organization_id: 2 }),
      ).rejects.toBeInstanceOf(DeviationScopeUnavailableError);
      expect(await updateDeviation(2, 9, { status: 'acknowledged' }, 'a')).toBeNull();
      expect(await deleteDeviation(2, 9)).toBe(false);
      // No unscoped statement ever ran for it.
      const ran = queryMock.mock.calls.map((c) => String(c[0]));
      expect(ran.filter((q) => q.includes('protocol_deviations') && !q.includes('organization_id'))).toEqual([]);
    });

    it('a failure that is not "no such column" is not read as one', async () => {
      queryMock.mockRejectedValueOnce(new Error('connection lost'));
      await expect(listDeviations(1, 'all')).rejects.toThrow('connection lost');
      expect(queryMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('scanForDeviations', () => {
  it('every anomaly insert is idempotent (ON CONFLICT auto_key DO NOTHING) and inserted count sums rowCounts', async () => {
    // study_start null => rule 1b skipped; 4 inserts run.
    let inserts = 0;
    queryMock.mockImplementation((sqlArg: unknown) => {
      const sql = typeof sqlArg === 'string' ? sqlArg : '';
      if (sql.includes('FROM system_config WHERE config_key')) {
        return Promise.resolve({ rows: [{ config_value: PROTOCOL }] });
      }
      if (sql.includes('INSERT INTO protocol_deviations')) {
        expect(sql).toContain('ON CONFLICT (auto_key) DO NOTHING');
        inserts++;
        return Promise.resolve({ rowCount: 1 });
      }
      return Promise.resolve({ rows: [] });
    });
    const { inserted } = await scanForDeviations();
    expect(inserts).toBe(4);
    expect(inserted).toBe(4);
  });

  it('a re-scan over unchanged data inserts nothing (conflict path)', async () => {
    queryMock.mockImplementation((sqlArg: unknown) => {
      const sql = typeof sqlArg === 'string' ? sqlArg : '';
      if (sql.includes('FROM system_config WHERE config_key')) {
        return Promise.resolve({ rows: [{ config_value: PROTOCOL }] });
      }
      if (sql.includes('INSERT INTO protocol_deviations')) return Promise.resolve({ rowCount: 0 });
      return Promise.resolve({ rows: [] });
    });
    const { inserted } = await scanForDeviations();
    expect(inserted).toBe(0);
  });

  it('runs the system_config-row rule only when a study window start is set', async () => {
    const withWindow = { ...PROTOCOL, study_start: '2026-01-01T00:00:00Z' };
    let inserts = 0;
    queryMock.mockImplementation((sqlArg: unknown) => {
      const sql = typeof sqlArg === 'string' ? sqlArg : '';
      if (sql.includes('FROM system_config WHERE config_key')) {
        return Promise.resolve({ rows: [{ config_value: withWindow }] });
      }
      if (sql.includes('INSERT INTO protocol_deviations')) {
        inserts++;
        return Promise.resolve({ rowCount: 0 });
      }
      return Promise.resolve({ rows: [] });
    });
    await scanForDeviations();
    expect(inserts).toBe(5); // 1a, 1b, 2, 3, 4
  });

  describe('is the study organisation only', () => {
    const inserts = (): string[] =>
      queryMock.mock.calls.map((c) => String(c[0])).filter((sql) => sql.includes('INSERT INTO protocol_deviations'));
    const withColumn = (present: boolean) =>
      queryMock.mockImplementation((sqlArg: unknown) => {
        const sql = String(sqlArg);
        if (sql.includes('FROM system_config WHERE config_key')) {
          return Promise.resolve({ rows: [{ config_value: { ...PROTOCOL, study_start: '2026-01-01T00:00:00Z' } }] });
        }
        if (!present && /created_by, organization_id\)/.test(sql)) {
          return Promise.reject(Object.assign(new Error('no column'), { code: '42703' }));
        }
        return Promise.resolve({ rows: [], rowCount: 1 });
      });

    it('all five inserts name the organisation, and every participant-derived one reads its rows only', async () => {
      withColumn(true);
      expect(await scanForDeviations()).toEqual({ inserted: 5 });
      expect(inserts()).toHaveLength(5);
      for (const sql of inserts()) {
        expect(sql).toMatch(/created_by, organization_id\)/);
        expect(sql).toMatch(/'system', \(SELECT org_id FROM organizations WHERE slug = 'irb-study'\)/);
      }
      const derived = inserts().filter((sql) => /therapy_sessions ts|participant_consents pc/.test(sql));
      expect(derived).toHaveLength(4);
      for (const sql of derived) expect(sql).toContain('ou.organization_id');
    });

    it('without the column each insert runs again without it, still filtered', async () => {
      withColumn(false);
      expect(await scanForDeviations()).toEqual({ inserted: 5 });
      const legacy = inserts().filter((sql) => /created_by\)/.test(sql));
      expect(legacy).toHaveLength(5);
      expect(legacy.filter((sql) => sql.includes('ou.organization_id'))).toHaveLength(4);
    });

    it('any other failure is not retried', async () => {
      queryMock.mockImplementation((sqlArg: unknown) =>
        String(sqlArg).includes('INSERT INTO protocol_deviations')
          ? Promise.reject(new Error('connection lost'))
          : Promise.resolve({ rows: [{ config_value: PROTOCOL }] }),
      );
      await expect(scanForDeviations()).rejects.toThrow('connection lost');
      expect(inserts()).toHaveLength(1);
    });
  });
});
