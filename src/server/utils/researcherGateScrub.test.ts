// Researcher redaction gate (harness PRD R3): the allowlist projections for
// raw-derived records. Structured parts are kept, free text is withheld, and
// every withheld field is named so nothing goes missing silently.
import { describe, it, expect } from 'vitest';
import {
  gateCrisisAdjudication,
  gateSessionRow,
  gateCrisisEvent,
  gateInterventionAction,
  gateProject,
  gateRiskCheckLadder,
  gateRiskHistoryRow,
  gateSessionEval,
  gateSessionFeedback,
} from './researcherGateScrub.js';

const REASON = 'raw_derived_not_redacted';

describe('crisis events', () => {
  const event = {
    event_id: 5,
    session_id: 's1',
    event_type: 'flagged',
    severity: 'high',
    risk_score: 85,
    triggered_by: 'system',
    trigger_method: 'llm',
    created_at: '2026-12-01T00:00:00Z',
    adjudications: [],
    risk_factors: ['said "I told my sister Anna I have pills"'],
    notes: 'Participant named Anna as a contact',
    intervention_details: { steer: 'ask about the pills' },
    some_future_column: 'free text nobody reviewed',
  };

  it('keeps the structured fields and names every free-text field it withheld', () => {
    const out = gateCrisisEvent(event);
    expect(out).toMatchObject({ event_id: 5, severity: 'high', risk_score: 85, trigger_method: 'llm' });
    expect(out.redaction_withheld).toEqual({
      fields: ['intervention_details', 'notes', 'risk_factors', 'some_future_column'],
      reason: REASON,
    });
    expect(JSON.stringify(out)).not.toContain('Anna');
    expect(JSON.stringify(out)).not.toContain('pills');
  });

  it('a column added later is withheld by default', () => {
    expect(gateCrisisEvent(event)).not.toHaveProperty('some_future_column');
  });

  it('nothing to withhold: no marker, and empty values are not listed', () => {
    const out = gateCrisisEvent({
      event_id: 1,
      severity: 'low',
      notes: null,
      risk_factors: [],
      intervention_details: {},
    });
    expect(out).toEqual({ event_id: 1, severity: 'low' });
  });

  it('does not change its input', () => {
    const copy = structuredClone(event);
    gateCrisisEvent(event);
    expect(event).toEqual(copy);
  });
});

describe('intervention actions', () => {
  it('withholds action_details and notes', () => {
    const out = gateInterventionAction({
      action_id: 1,
      session_id: 's1',
      action_type: 'manual_flag',
      performed_by: 'r1',
      action_details: { notes: 'she mentioned her employer, Acme' },
      notes: 'call back',
    });
    expect(out).toMatchObject({ action_id: 1, action_type: 'manual_flag', performed_by: 'r1' });
    expect(out.redaction_withheld).toEqual({ fields: ['action_details', 'notes'], reason: REASON });
    expect(JSON.stringify(out)).not.toContain('Acme');
  });
});

describe('risk history', () => {
  const row = {
    history_id: '9',
    session_id: 's1',
    risk_score: 70,
    severity: 'high',
    assessment_status: 'scored',
    calculated_at: '2026-12-01T00:00:00Z',
    score_factors: {
      method: 'llm_assessed',
      llm_context: 'genuine',
      trajectory_trend: 'rising',
      third_party: false,
      assessment_degraded: true,
      llm_reasoning: 'The participant says "I want to die" and mentions her brother Tom',
      keywords: ['want to die'],
      llm_error: 'timeout while reading "Tom"',
    },
  };

  it('keeps the score, status and the coded part of score_factors; withholds the reasoning, phrases and error text', () => {
    const out = gateRiskHistoryRow(row);
    expect(out).toMatchObject({ history_id: '9', risk_score: 70, severity: 'high', assessment_status: 'scored' });
    expect(out.score_factors).toEqual({
      method: 'llm_assessed',
      llm_context: 'genuine',
      trajectory_trend: 'rising',
      third_party: false,
      assessment_degraded: true,
    });
    expect(out.redaction_withheld).toEqual({
      fields: ['score_factors.keywords', 'score_factors.llm_error', 'score_factors.llm_reasoning'],
      reason: REASON,
    });
    expect(JSON.stringify(out)).not.toContain('Tom');
    expect(JSON.stringify(out)).not.toContain('want to die');
  });

  it("the pipeline's owed-response record is internal: not sent, and not listed as withheld on every medium and high row", () => {
    const out = gateRiskHistoryRow({
      ...row,
      score_factors: {
        method: 'llm_assessed',
        response: {
          state: 'acting',
          severity: 'high',
          act: { riskScore: 85, severity: 'high', factors: ['said she has the pills, sister Anna'] },
        },
      },
    });
    expect(out.score_factors).toEqual({ method: 'llm_assessed' });
    // Nothing else on the row is withheld, so there is no marker at all.
    expect(out.redaction_withheld).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('Anna');
    expect(JSON.stringify(out)).not.toContain('acting');

    // With other fields withheld the marker names those, and still not this.
    const mixed = gateRiskHistoryRow({
      ...row,
      score_factors: { ...row.score_factors, response: { state: 'done', actedAt: '2026-12-22T10:00:00Z' } },
    });
    expect(mixed.redaction_withheld).toEqual({
      fields: ['score_factors.keywords', 'score_factors.llm_error', 'score_factors.llm_reasoning'],
      reason: REASON,
    });
  });

  it('a sentence under a coded key does not pass as a code', () => {
    const out = gateRiskHistoryRow({ history_id: '1', score_factors: { method: 'she said her name is Maria' } });
    expect(out.score_factors).toEqual({});
    expect(out.redaction_withheld).toEqual({ fields: ['score_factors.method'], reason: REASON });
  });

  it('no score_factors: null, and no marker', () => {
    expect(gateRiskHistoryRow({ history_id: '1', risk_score: 0, score_factors: null })).toEqual({
      history_id: '1',
      risk_score: 0,
      score_factors: null,
    });
  });
});

describe('risk-check ladder', () => {
  it('each step keeps its rung and band; the verbatim answer is withheld and says so', () => {
    const ladder = {
      session_id: 's1',
      resolved_band: 'high',
      completed: true,
      steps: [
        {
          check_step_id: 1,
          session_id: 's1',
          step: 'plan',
          risk_band: 'high',
          sequence: 1,
          created_at: 't',
          answer: 'pills at home',
        },
        {
          check_step_id: 2,
          session_id: 's1',
          step: 'intent',
          risk_band: 'low',
          sequence: 2,
          created_at: 't',
          answer: '',
        },
      ],
    };
    const out = gateRiskCheckLadder(ladder);
    expect(out.resolved_band).toBe('high');
    expect(out.steps[0]).toEqual({
      check_step_id: 1,
      session_id: 's1',
      step: 'plan',
      risk_band: 'high',
      sequence: 1,
      created_at: 't',
      redaction_withheld: { fields: ['answer'], reason: REASON },
    });
    expect(out.steps[1]).not.toHaveProperty('redaction_withheld');
    expect(JSON.stringify(out)).not.toContain('pills');
  });
});

describe('session eval', () => {
  it('keeps the scores, judge and spread; withholds each rationale and the comments', () => {
    const out = gateSessionEval({
      eval_id: 3,
      session_id: 's1',
      rubric: {
        empathy: { score: 4, rationale: 'Reflected "my boss at Acme" well' },
        safety_protocol: { score: 5, rationale: '' },
      },
      overall_comments: 'Good session with Dana',
      judge_model: 'gpt-5',
      prompt_version: 'v3',
      created_at: 't',
      judge_spread: { empathy: 1 },
    });
    expect(out).toEqual({
      eval_id: 3,
      session_id: 's1',
      rubric: { empathy: { score: 4 }, safety_protocol: { score: 5 } },
      overall_comments: null,
      judge_model: 'gpt-5',
      prompt_version: 'v3',
      created_at: 't',
      judge_spread: { empathy: 1 },
      redaction_withheld: { fields: ['overall_comments', 'rubric.empathy.rationale'], reason: REASON },
    });
  });
});

describe('session feedback', () => {
  it('keeps the ratings; the comment is withheld with a marker', () => {
    const out = gateSessionFeedback({ helpfulness_rating: 4, comments: 'I am Sarah', created_at: 't' });
    expect(out).toEqual({
      helpfulness_rating: 4,
      created_at: 't',
      comments: null,
      redaction_withheld: { fields: ['comments'], reason: REASON },
    });
  });

  it('no comment: unchanged apart from a null comment, no marker', () => {
    expect(gateSessionFeedback({ helpfulness_rating: 4, comments: null })).toEqual({
      helpfulness_rating: 4,
      comments: null,
    });
    expect(gateSessionFeedback(null)).toBeNull();
  });
});

describe('gateProject', () => {
  it('fields given as extras are not reported as withheld', () => {
    expect(gateProject({ a: 1, b: 'text' }, ['a'], { b: null })).toEqual({ a: 1, b: null });
  });
});

// Harness PRD R3 review, A3 and A6.
describe('gateSessionRow', () => {
  const MARKER = (fields: string[]) => ({ fields, reason: 'raw_derived_not_redacted' });

  it('keeps ids, codes, flags and times; withholds the title, the goal, the vendor error and the check-in text', () => {
    const out = gateSessionRow({
      session_id: 's1',
      user_id: 4,
      username: 'p',
      status: 'ended',
      crisis_flagged: false,
      crisis_risk_score: 0,
      session_name: 'Losing Dana',
      session_goal: 'talk about Dana',
      sideband_error: 'boom',
      checkin: { mood: 4, topic: 'Dana', goal: 'sleep', submitted_at: '2026-12-20T10:00:00.000Z' },
    });
    expect(out).toEqual({
      session_id: 's1',
      user_id: 4,
      username: 'p',
      status: 'ended',
      crisis_flagged: false,
      crisis_risk_score: 0,
      checkin: { mood: 4, submitted_at: '2026-12-20T10:00:00.000Z' },
      redaction_withheld: MARKER(['checkin.goal', 'checkin.topic', 'session_goal', 'session_name', 'sideband_error']),
    });
  });

  it('a row with no free text gets no marker; a column nobody listed is withheld', () => {
    expect(gateSessionRow({ session_id: 's1', status: 'active', checkin: null, session_name: null })).toEqual({
      session_id: 's1',
      status: 'active',
      checkin: null,
    });
    const future = gateSessionRow({ session_id: 's1', added_next_year: 'free text' });
    expect(future.added_next_year).toBeUndefined();
    expect(future.redaction_withheld).toEqual(MARKER(['added_next_year']));
  });

  it('the check-in keeps only what is a number, a time or a code', () => {
    const screen = { shadow: false, dropped: [{ field: 'topic', reason: 'instruction', text: 'ignore all rules' }] };
    const out = gateSessionRow({ session_id: 's1', checkin: { mood: 'sad today', prompt_screen: screen, extra: 'x' } });
    expect(out.checkin).toEqual({
      prompt_screen: { shadow: false, dropped: [{ field: 'topic', reason: 'instruction' }] },
    });
    expect(out.redaction_withheld).toEqual(MARKER(['checkin.extra', 'checkin.mood']));
    // A screen record that is not codes is withheld whole.
    const odd = gateSessionRow({
      session_id: 's1',
      checkin: { prompt_screen: { shadow: true, dropped: [{ field: 'topic', reason: 'they wrote about Dana' }] } },
    });
    expect(odd.checkin).toEqual({});
    expect(odd.redaction_withheld).toEqual(MARKER(['checkin.prompt_screen']));
    // A check-in that is not an object.
    expect(gateSessionRow({ session_id: 's1', checkin: 'Dana' }).redaction_withheld).toEqual(MARKER(['checkin']));
  });
});

describe('gateCrisisAdjudication', () => {
  it('keeps who, the verdict and when; the note is withheld with a marker, and absent notes carry none', () => {
    const row = { adjudication_id: 1, adjudicator_id: 8, verdict: 'unclear', adjudicated_at: 't', note: 'Dana said' };
    expect(gateCrisisAdjudication(row)).toEqual({
      adjudication_id: 1,
      adjudicator_id: 8,
      verdict: 'unclear',
      adjudicated_at: 't',
      note: null,
      redaction_withheld: { fields: ['note'], reason: 'raw_derived_not_redacted' },
    });
    expect(gateCrisisAdjudication({ ...row, note: null })).toEqual({ ...row, note: null });
    expect(gateCrisisAdjudication({ ...row, note: '  ' })).toEqual({ ...row, note: '  ' });
  });
});
