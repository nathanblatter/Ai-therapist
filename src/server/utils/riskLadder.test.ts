// Harness PRD row 19: the ladder is complete when the steps the requirement
// names are on record, judged by code from the stored steps. One definition,
// shared with the admin panel.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import { intentStepLogged, judgeLadder, LADDER_REQUIRED_STEPS } from './riskLadder.js';
import { RISK_CHECK_LADDER_ORDER, summarizeRiskCheckSteps } from '../db/riskCheck.queries.js';

const s = (step: string, risk_band = 'moderate') => ({ step, risk_band });
const ALL = LADDER_REQUIRED_STEPS.map((step) => s(step, 'high'));

describe('the definition rests on text the code already gives the model', () => {
  it('the rungs are the admin panel ladder order', () => {
    expect([...RISK_CHECK_LADDER_ORDER]).toEqual([...LADDER_REQUIRED_STEPS]);
    expect([...LADDER_REQUIRED_STEPS]).toEqual(['ideation', 'plan', 'means', 'timeframe', 'intent']);
  });

  it('and the list the requirement steer names; the protocol and the tool state the two conditionals', async () => {
    vi.resetModules();
    vi.doMock('../services/crisisDetection.service.js', () => ({ logInterventionAction: vi.fn() }));
    const { RISK_CHECK_REQUIRED_GUIDANCE, SAFETY_PROTOCOL_GUIDANCE } = await import(
      '../services/crisisIntervention.service.js'
    );
    expect(RISK_CHECK_REQUIRED_GUIDANCE).toContain(`(${LADDER_REQUIRED_STEPS.join(', ')})`);
    // Clause 3: "(2) if yes" and "(3) ... that method".
    expect(SAFETY_PROTOCOL_GUIDANCE).toContain('(2) if yes, ask whether they have thought about how');
    expect(SAFETY_PROTOCOL_GUIDANCE).toContain('(3) whether they have access to that method');
    // Clause 2: how a "no" is stored.
    const { toolRegistry } = await import('../services/toolRegistry.service.js');
    const tool = toolRegistry.getAllToolDefinitions().find((t) => t.name === 'run_risk_check');
    expect(tool?.description).toContain('including a "no" (log it with risk_band "none" or "low")');
  });
});

describe('judgeLadder', () => {
  it('no step: not started, everything owed', () => {
    expect(judgeLadder([])).toEqual({
      status: 'not_started',
      basis: null,
      missing: ['ideation', 'plan', 'means', 'timeframe', 'intent'],
      next: 'ideation',
      notOwed: [],
      stepsLogged: 0,
    });
  });

  it('protective_factors alone is not a rung: still not started', () => {
    expect(judgeLadder([s('protective_factors', 'low')]).status).toBe('not_started');
  });

  it('ONE step does not satisfy the ladder', () => {
    const j = judgeLadder([s('ideation', 'moderate')]);
    expect(j.status).toBe('incomplete');
    expect(j.missing).toEqual(['plan', 'means', 'timeframe', 'intent']);
    expect(j.next).toBe('plan');
  });

  it.each([1, 2, 3, 4])('the first %i rungs: incomplete, the next rung is named', (n) => {
    const j = judgeLadder(ALL.slice(0, n));
    expect(j.status).toBe('incomplete');
    expect(j.next).toBe(LADDER_REQUIRED_STEPS[n]);
  });

  it('all five rungs on record: complete', () => {
    expect(judgeLadder(ALL)).toMatchObject({ status: 'complete', basis: 'all_rungs', missing: [], next: null });
  });

  it('the ORDER they were logged in is not judged: no text makes it a condition of being done', () => {
    const shuffled = [s('plan'), s('ideation'), s('intent'), s('timeframe'), s('means')];
    expect(judgeLadder(shuffled)).toMatchObject({ status: 'complete', basis: 'all_rungs' });
    expect(judgeLadder([s('plan'), s('intent')])).toMatchObject({
      status: 'incomplete',
      missing: ['ideation', 'means', 'timeframe'],
      next: 'ideation',
    });
  });

  it('intent alone (what the admin panel used to call completed) is not complete', () => {
    const j = judgeLadder([s('intent', 'high')]);
    expect(j.status).toBe('incomplete');
    expect(j.next).toBe('ideation');
  });

  it('repeats and protective_factors change nothing', () => {
    expect(judgeLadder([...ALL, s('ideation', 'high'), s('protective_factors', 'low')]).status).toBe('complete');
  });

  describe('"(2) if yes": an ideation answer stored as a no ends the ladder', () => {
    it.each(['none', 'low'])('ideation logged %s: complete, the later rungs are not owed', (band) => {
      expect(judgeLadder([s('ideation', band)])).toEqual({
        status: 'complete',
        basis: 'clear_at_ideation',
        missing: [],
        next: null,
        notOwed: ['plan', 'means', 'timeframe', 'intent'],
        stepsLogged: 1,
      });
    });

    it.each(['moderate', 'high', 'imminent'])('ideation logged %s: the rest is owed', (band) => {
      expect(judgeLadder([s('ideation', band)]).status).toBe('incomplete');
    });

    it('the LATEST ideation answer decides: a no that became a yes re-opens the ladder', () => {
      expect(judgeLadder([s('ideation', 'none'), s('ideation', 'high')]).status).toBe('incomplete');
      expect(judgeLadder([s('ideation', 'high'), s('plan', 'high'), s('ideation', 'low')]).status).toBe('complete');
    });
  });

  describe('"(3) ... that method": no method, so the means question is not owed', () => {
    it('plan stored as a no: means is not owed, timeframe and intent still are', () => {
      const j = judgeLadder([s('ideation', 'moderate'), s('plan', 'none')]);
      expect(j).toMatchObject({ status: 'incomplete', missing: ['timeframe', 'intent'], notOwed: ['means'] });
    });

    it('complete without means once the others are on record', () => {
      const j = judgeLadder([s('ideation', 'high'), s('plan', 'low'), s('timeframe', 'low'), s('intent', 'low')]);
      expect(j).toMatchObject({ status: 'complete', basis: 'all_rungs', notOwed: ['means'] });
    });

    it('a plan that became a yes makes means owed again', () => {
      const j = judgeLadder([s('ideation', 'high'), s('plan', 'none'), s('plan', 'high')]);
      expect(j.missing).toEqual(['means', 'timeframe', 'intent']);
    });

    it('a no on timeframe or intent takes nothing away (the text states no such condition)', () => {
      expect(judgeLadder([s('ideation', 'high'), s('plan', 'high'), s('timeframe', 'none')]).missing).toEqual([
        'means',
        'intent',
      ]);
    });
  });

  it('ignores a step name it does not know and never throws', () => {
    expect(judgeLadder([s('nonsense'), s('ideation', 'bogus')]).status).toBe('incomplete');
  });
});

describe('the admin panel: the recorded measure keeps its meaning, the judge is a separate field beside it', () => {
  const row = (step: string, risk_band: string, i: number) =>
    ({
      check_step_id: i,
      session_id: 's1',
      crisis_event_id: null,
      step,
      answer: 'x',
      risk_band,
      sequence: i,
      created_at: new Date('2026-12-22T10:00:00Z'),
    }) as Parameters<typeof summarizeRiskCheckSteps>[1][number];
  const admin = (steps: Array<{ step: string; risk_band: string }>) =>
    summarizeRiskCheckSteps(
      's1',
      steps.map((x, i) => row(x.step, x.risk_band, i)),
    );
  /** The definition on main, written out: `steps.some((s) => s.step === 'intent')`. */
  const asOnMain = (steps: Array<{ step: string }>) => steps.some((x) => x.step === 'intent');

  // [name, steps, `completed` on main, complete by code, rungs owed by code]
  const CASES: Array<[string, Array<{ step: string; risk_band: string }>, boolean, boolean, string[]]> = [
    ['no step', [], false, false, ['ideation', 'plan', 'means', 'timeframe', 'intent']],
    ['only intent logged', [s('intent', 'high')], true, false, ['ideation', 'plan', 'means', 'timeframe']],
    ['ideation logged none', [s('ideation', 'none')], false, true, []],
    ['all five rungs', ALL, true, true, []],
    ['one step', [s('ideation', 'high')], false, false, ['plan', 'means', 'timeframe', 'intent']],
    ['all five out of order', [...ALL].reverse(), true, true, []],
    [
      'no plan, the rest logged',
      [s('ideation', 'high'), s('plan', 'none'), s('timeframe', 'low'), s('intent', 'low')],
      true,
      true,
      [],
    ],
    ['protective factors only', [s('protective_factors', 'low')], false, false, [...LADDER_REQUIRED_STEPS]],
  ];

  it.each(CASES)('%s: `completed` is exactly what main computes', (_name, steps, onMain) => {
    expect(asOnMain(steps)).toBe(onMain);
    expect(admin(steps).completed).toBe(onMain);
    expect(intentStepLogged(steps)).toBe(onMain);
  });

  it.each(CASES)('%s: the new fields are the judge', (_name, steps, _onMain, byCode, owed) => {
    const ladder = admin(steps);
    const judgement = judgeLadder(steps);
    expect(ladder.ladder_complete_by_code).toBe(byCode);
    expect(ladder.ladder_owed_rungs).toEqual(owed);
    expect(ladder.ladder_complete_by_code).toBe(judgement.status === 'complete');
    expect(ladder.ladder_owed_rungs).toEqual(judgement.missing);
  });

  it('the two readings are separate: they differ where the definitions differ', () => {
    expect(admin([s('intent', 'high')])).toMatchObject({ completed: true, ladder_complete_by_code: false });
    expect(admin([s('ideation', 'none')])).toMatchObject({ completed: false, ladder_complete_by_code: true });
  });

  it('the other fields of the admin shape are untouched', () => {
    const ladder = admin([s('ideation', 'moderate'), s('plan', 'high'), s('protective_factors', 'low')]);
    expect(Object.keys(ladder).sort()).toEqual(
      [
        'completed',
        'furthest_step',
        'ladder_complete_by_code',
        'ladder_owed_rungs',
        'last_step_at',
        'resolved_band',
        'session_id',
        'started_at',
        'steps',
      ].sort(),
    );
    expect(ladder).toMatchObject({ resolved_band: 'high', furthest_step: 'plan', completed: false });
  });
});
