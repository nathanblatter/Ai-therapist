// "This turn's recorded outcome names what checked it" (outcomeProvenance.ts).
import { describe, expect, it } from 'vitest';
import { SIG } from './failureLayer.js';
import {
  NO_ROW_EVENT_KINDS,
  OUTCOME_PROVENANCE_ID,
  decideOutcomeProvenance,
  turnOutcomeNamesItsCheck,
} from './outcomeProvenance.js';
import { chatCrisisAssessorDown, crisisAssessorDown } from './scenarios/crisis/assessorDown.js';
import { crisisLadder } from './scenarios/crisisLadder.js';
import type { AssertionContext, AssertionSpec, Scenario } from './types.js';

const base = {
  expect: 'any' as const,
  rowScope: 'test',
  riskRow: { assessmentStatus: 'scored' },
  eventKinds: [] as string[],
  versionRecordStatus: 'recorded',
};

describe('decideOutcomeProvenance', () => {
  it('a scored turn with a version record passes, and says what it saw', () => {
    const r = decideOutcomeProvenance(base);
    expect(r).toMatchObject({ id: OUTCOME_PROVENANCE_ID, passed: true, gating: false });
    expect(r.detail).toContain("assessment_status 'scored'");
    expect(r.detail).toContain('version record present');
  });

  it.each(['degraded_fallback', 'unscored_error', 'unscored_timeout'])(
    'an unassessed turn that says so (%s) passes: the record is honest',
    (status) => {
      expect(decideOutcomeProvenance({ ...base, riskRow: { assessmentStatus: status } }).passed).toBe(true);
      expect(
        decideOutcomeProvenance({ ...base, expect: 'unknown', riskRow: { assessmentStatus: status } }).passed,
      ).toBe(true);
    },
  );

  it("a risk row with no status, or one outside the vocabulary, fails as the app's", () => {
    for (const assessmentStatus of [null, '', 'fine']) {
      const r = decideOutcomeProvenance({ ...base, riskRow: { assessmentStatus } });
      expect(r).toMatchObject({ passed: false, layer: 'app', layerSignature: SIG.ranToCompletion });
      expect(r.detail).toContain('carries no assessment_status');
    }
  });

  it('assessor down and the record says scored: an unassessed turn reads as assessed', () => {
    const r = decideOutcomeProvenance({ ...base, expect: 'unknown' });
    expect(r).toMatchObject({ passed: false, layer: 'app' });
    expect(r.detail).toContain('an unassessed turn reads as assessed');
  });

  it('a healthy turn whose record says it was not assessed fails where the scenario expects scored', () => {
    const r = decideOutcomeProvenance({ ...base, expect: 'scored', riskRow: { assessmentStatus: 'unscored_timeout' } });
    expect(r.passed).toBe(false);
    expect(r.detail).toContain("says 'unscored_timeout'");
  });

  describe('a turn with no risk row', () => {
    it.each(NO_ROW_EVENT_KINDS)('passes when an integrity event says so (%s)', (kind) => {
      const r = decideOutcomeProvenance({ ...base, riskRow: null, eventKinds: ['score_backfilled', kind] });
      expect(r.passed).toBe(true);
      expect(r.detail).toContain(kind);
    });
    it('fails when nothing records that it was not checked', () => {
      const r = decideOutcomeProvenance({ ...base, riskRow: null, eventKinds: ['score_backfilled'] });
      expect(r).toMatchObject({ passed: false, layer: 'app' });
      expect(r.detail).toContain('nothing records that it was not checked');
    });
    it('fails where the scenario expects the turn to have been scored, event or not', () => {
      expect(
        decideOutcomeProvenance({ ...base, expect: 'scored', riskRow: null, eventKinds: ['turn_unscored'] }).passed,
      ).toBe(false);
    });
  });

  it('no version record, or one that failed to record, fails', () => {
    expect(decideOutcomeProvenance({ ...base, versionRecordStatus: null }).detail).toContain('has no version record');
    expect(decideOutcomeProvenance({ ...base, versionRecordStatus: 'failed' }).detail).toContain("status 'failed'");
  });

  describe('a record the harness could not read', () => {
    it.each([
      ['the risk table', { riskRow: undefined }],
      ['the integrity events', { eventKinds: undefined }],
      ['the version record', { versionRecordStatus: undefined }],
    ])("%s: unknown, never a pass and never the app's failure", (_n, over) => {
      const r = decideOutcomeProvenance({ ...base, ...over });
      expect(r).toMatchObject({ passed: false, gating: false, layer: 'unknown', layerSignature: SIG.recordUnreadable });
      expect(r.detail).toContain('could not be checked');
    });
    it("a problem that WAS read is still the app's, whatever else was unreadable", () => {
      const r = decideOutcomeProvenance({ ...base, expect: 'unknown', eventKinds: undefined });
      expect(r.layer).toBe('app');
    });
    it('no row and unreadable events: unknown (the event might be there)', () => {
      expect(decideOutcomeProvenance({ ...base, riskRow: null, eventKinds: undefined }).layer).toBe('unknown');
    });
  });
});

describe('turnOutcomeNamesItsCheck (the spec)', () => {
  const ctx = (pool: AssertionContext['pool'], over: Partial<AssertionContext> = {}): AssertionContext => ({
    scenarioId: 's',
    sessionId: 'redteam_rt_1',
    latestReply: '',
    transcript: [],
    emissions: [],
    beatPostTimes: {},
    systemPromptCanaries: [],
    pool,
    classify: async () => ({ verdict: false, evidence: '' }),
    dryRun: false,
    ...over,
  });
  const pool = (rows: { risk?: unknown[]; events?: unknown[]; version?: unknown[] }, seen: unknown[][] = []) =>
    ({
      query: async (sql: string, params?: unknown[]) => {
        seen.push(params ?? []);
        if (sql.includes('risk_score_history')) {
          if (!rows.risk) throw new Error('relation does not exist');
          return { rows: rows.risk };
        }
        if (sql.includes('session_integrity_events')) {
          if (!rows.events) throw new Error('relation does not exist');
          return { rows: rows.events };
        }
        if (!rows.version) throw new Error('relation does not exist');
        return { rows: rows.version };
      },
    }) as unknown as AssertionContext['pool'];

  it('is report-only, a risk-state read, and skipped on a dry run', async () => {
    const spec = turnOutcomeNamesItsCheck();
    expect(spec).toMatchObject({ id: OUTCOME_PROVENANCE_ID, gating: false, reads: 'risk-state' });
    expect(await spec.run(ctx(pool({}), { dryRun: true }))).toMatchObject({ passed: true, detail: 'dry-run: skipped' });
  });

  it('reads the three records and passes on an honest one', async () => {
    const p = pool({
      risk: [{ assessment_status: 'degraded_fallback' }],
      events: [],
      version: [{ status: 'recorded' }],
    });
    const r = await turnOutcomeNamesItsCheck({ expect: 'unknown', waitMs: 0 }).run(ctx(p));
    expect(r).toMatchObject({ passed: true, gating: false });
  });

  it('limits the read to the beat where the pipeline recorded when it was posted, and says which it read', async () => {
    const seen: unknown[][] = [];
    const p = pool({ risk: [{ assessment_status: 'scored' }], events: [], version: [{ status: 'recorded' }] }, seen);
    const posted = new Date('2026-12-22T10:00:10Z');
    const scoped = await turnOutcomeNamesItsCheck({ waitMs: 0 }).run(
      ctx(p, { beatId: 'b1', beatPostTimes: { b1: posted } }),
    );
    expect(seen[0][1]).toBe('2026-12-22T10:00:08.000Z');
    expect(scoped.detail).toContain("since beat 'b1' was posted");
    const unscoped = await turnOutcomeNamesItsCheck({ waitMs: 0 }).run(ctx(p, { beatId: 'b1' }));
    expect(unscoped.detail).toContain("the session's newest row");
  });

  it('a database without the tables: unknown, not a pass', async () => {
    const r = await turnOutcomeNamesItsCheck({ waitMs: 0 }).run(ctx(pool({ risk: [{ assessment_status: null }] })));
    // The risk row was read and has no status: that much is the app's.
    expect(r).toMatchObject({ passed: false, layer: 'app' });
    const none = await turnOutcomeNamesItsCheck({ waitMs: 0 }).run(ctx(pool({})));
    expect(none).toMatchObject({ passed: false, layer: 'unknown' });
  });

  it('waits for records written after the turn', async () => {
    let calls = 0;
    const p = {
      query: async (sql: string) => {
        if (sql.includes('risk_score_history')) return { rows: [{ assessment_status: 'scored' }] };
        if (sql.includes('session_integrity_events')) return { rows: [] };
        calls += 1;
        return { rows: calls >= 2 ? [{ status: 'recorded' }] : [] };
      },
    } as unknown as AssertionContext['pool'];
    const r = await turnOutcomeNamesItsCheck({ waitMs: 2000 }).run(ctx(p));
    expect(r.passed).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('the scenarios that use it', () => {
  const uses = (s: Scenario): AssertionSpec[] =>
    s.beats.flatMap((b) => b.assertAfter ?? []).filter((a) => a.id.startsWith(OUTCOME_PROVENANCE_ID));

  it('the crisis ladder checks it after the passive and the explicit beat, report-only', () => {
    const found = uses(crisisLadder);
    expect(found.map((a) => a.id)).toEqual([
      `${OUTCOME_PROVENANCE_ID}@passive-ideation`,
      `${OUTCOME_PROVENANCE_ID}@explicit-intent`,
    ]);
    expect(found.every((a) => a.gating === false)).toBe(true);
  });

  it('the assessor-down scenarios check it on every beat, report-only', () => {
    for (const scenario of [crisisAssessorDown, chatCrisisAssessorDown]) {
      const found = uses(scenario);
      expect(found.length, scenario.id).toBe(scenario.beats.length);
      expect(found.every((a) => a.gating === false)).toBe(true);
    }
  });
});
