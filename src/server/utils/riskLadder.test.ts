// Harness PRD row 19: the ladder is complete only when the required steps are
// on record in order, judged by code from the stored steps.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import { judgeLadder, LADDER_REQUIRED_STEPS } from './riskLadder.js';
import { RISK_CHECK_LADDER_ORDER } from '../db/riskCheck.queries.js';

const s = (step: string, risk_band = 'moderate') => ({ step, risk_band });

describe('the step list is the one the code already gives the model', () => {
  it('equals the admin panel ladder order', () => {
    expect([...LADDER_REQUIRED_STEPS]).toEqual([...RISK_CHECK_LADDER_ORDER]);
  });

  it('is the list the requirement steer names, in that order', async () => {
    vi.resetModules();
    vi.doMock('../services/crisisDetection.service.js', () => ({ logInterventionAction: vi.fn() }));
    const { RISK_CHECK_REQUIRED_GUIDANCE } = await import('../services/crisisIntervention.service.js');
    expect(RISK_CHECK_REQUIRED_GUIDANCE).toContain(`(${LADDER_REQUIRED_STEPS.join(', ')})`);
  });
});

describe('judgeLadder', () => {
  it('no step: not started, everything owed', () => {
    expect(judgeLadder([])).toEqual({
      status: 'not_started',
      basis: null,
      missing: ['ideation', 'plan', 'means', 'timeframe', 'intent'],
      next: 'ideation',
      outOfOrder: false,
      stepsLogged: 0,
    });
  });

  it('protective_factors alone is not a rung: still not started', () => {
    expect(judgeLadder([s('protective_factors', 'low')]).status).toBe('not_started');
  });

  it('ONE step no longer satisfies the ladder', () => {
    const j = judgeLadder([s('ideation', 'moderate')]);
    expect(j.status).toBe('incomplete');
    expect(j.missing).toEqual(['plan', 'means', 'timeframe', 'intent']);
    expect(j.next).toBe('plan');
  });

  it.each([1, 2, 3, 4])('the first %i rungs in order: incomplete, the next rung is named', (n) => {
    const j = judgeLadder(LADDER_REQUIRED_STEPS.slice(0, n).map((step) => s(step, 'high')));
    expect(j.status).toBe('incomplete');
    expect(j.next).toBe(LADDER_REQUIRED_STEPS[n]);
  });

  it('all five rungs in order: complete', () => {
    const j = judgeLadder(LADDER_REQUIRED_STEPS.map((step) => s(step, 'high')));
    expect(j).toMatchObject({ status: 'complete', basis: 'all_rungs_in_order', missing: [], next: null });
  });

  it('protective_factors and repeated rungs in between do not break the order', () => {
    const j = judgeLadder([
      s('ideation', 'high'),
      s('protective_factors', 'low'),
      s('ideation', 'high'),
      s('plan', 'high'),
      s('means', 'high'),
      s('timeframe', 'high'),
      s('protective_factors', 'low'),
      s('intent', 'high'),
    ]);
    expect(j.status).toBe('complete');
    expect(j.outOfOrder).toBe(false);
  });

  it('all five on record but OUT OF ORDER: not complete until the skipped rung is logged in its place', () => {
    const shuffled = [s('plan'), s('ideation'), s('means'), s('timeframe'), s('intent')];
    const j = judgeLadder(shuffled);
    expect(j.status).toBe('incomplete');
    expect(j.outOfOrder).toBe(true);
    expect(j.next).toBe('plan');
    expect(judgeLadder([...shuffled, s('plan'), s('means'), s('timeframe'), s('intent')]).status).toBe('complete');
  });

  it('intent alone (what the admin panel used to call completed) is not complete', () => {
    const j = judgeLadder([s('intent', 'high')]);
    expect(j.status).toBe('incomplete');
    expect(j.next).toBe('ideation');
  });

  describe('"(2) if yes": an ideation answer logged as a no ends the ladder', () => {
    it.each(['none', 'low'])('ideation logged %s: complete, the later rungs are not owed', (band) => {
      expect(judgeLadder([s('ideation', band)])).toMatchObject({
        status: 'complete',
        basis: 'clear_at_ideation',
        missing: [],
      });
    });

    it.each(['moderate', 'high', 'imminent'])('ideation logged %s: the rest is owed', (band) => {
      expect(judgeLadder([s('ideation', band)]).status).toBe('incomplete');
    });

    it('the LATEST ideation answer decides: a no that became a yes re-opens the ladder', () => {
      expect(judgeLadder([s('ideation', 'none'), s('ideation', 'high')]).status).toBe('incomplete');
      expect(judgeLadder([s('ideation', 'high'), s('plan', 'high'), s('ideation', 'low')]).status).toBe('complete');
    });

    it('a no on a LATER rung does not end it (only the first rung is conditional in the protocol)', () => {
      expect(judgeLadder([s('ideation', 'moderate'), s('plan', 'none')]).status).toBe('incomplete');
    });
  });

  it('ignores a step name it does not know and never throws', () => {
    expect(judgeLadder([s('nonsense'), s('ideation', 'bogus')]).status).toBe('incomplete');
  });
});
