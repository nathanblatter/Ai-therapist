// Researcher redaction gate (harness PRD R3): the allowlist projections for
// raw-derived records. Structured parts are kept, free text is withheld, and
// every withheld field is named so nothing goes missing silently.
import { describe, it, expect } from 'vitest';
import {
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
