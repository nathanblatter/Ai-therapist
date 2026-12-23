import { describe, it, expect } from 'vitest';
import {
  ASSESSMENT_STATUSES,
  ASSESSMENT_STATUS_LABEL,
  INTEGRITY_EVENT_KINDS,
  INTEGRITY_FILTERS,
  INTEGRITY_FLAGS,
  INTEGRITY_FLAG_DESCRIPTION,
  INTEGRITY_FLAG_LABEL,
  assessmentStatusFor,
  describeIntegrityEvent,
  isUnknownAssessment,
  isUnscoredTurnEvent,
  parseIntegrityFilter,
  raisedIntegrityFlags,
  storedAssessmentStatus,
} from './sessionIntegrity';

describe('assessmentStatusFor', () => {
  it('the assessor answered, or was not needed: scored, whatever the score', () => {
    expect(assessmentStatusFor(null, 0)).toBe('scored');
    expect(assessmentStatusFor(null, 90)).toBe('scored');
  });

  it('the assessor failed and a screen signal stood in: a degraded fallback', () => {
    expect(assessmentStatusFor('overloaded', 75)).toBe('degraded_fallback');
    expect(assessmentStatusFor('timeout', 15)).toBe('degraded_fallback');
  });

  it('the assessor failed and nothing stood in: unscored, never scored-as-zero', () => {
    expect(assessmentStatusFor('rate_limit', 0)).toBe('unscored_error');
    expect(assessmentStatusFor('quota', 0)).toBe('unscored_error');
    expect(assessmentStatusFor('timeout', 0)).toBe('unscored_timeout');
  });
});

describe('isUnknownAssessment', () => {
  it('everything but scored is unknown; a row with no status is not claimed either way', () => {
    expect(ASSESSMENT_STATUSES.filter(isUnknownAssessment)).toEqual([
      'degraded_fallback',
      'unscored_error',
      'unscored_timeout',
    ]);
    expect(isUnknownAssessment(null)).toBe(false);
    expect(isUnknownAssessment(undefined)).toBe(false);
  });
});

describe('storedAssessmentStatus', () => {
  it('uses the stored column when it holds a known value', () => {
    expect(storedAssessmentStatus({ assessment_status: 'unscored_timeout', risk_score: 0 })).toBe('unscored_timeout');
    expect(storedAssessmentStatus({ assessment_status: 'scored', risk_score: 40 })).toBe('scored');
  });

  it('a row from before the column: the assessment_degraded marker decides', () => {
    const degraded = { assessment_degraded: true, llm_error: 'timeout' };
    expect(storedAssessmentStatus({ risk_score: 0, score_factors: degraded })).toBe('unscored_timeout');
    expect(storedAssessmentStatus({ risk_score: 75, score_factors: degraded })).toBe('degraded_fallback');
    expect(storedAssessmentStatus({ risk_score: 0, score_factors: { assessment_degraded: true } })).toBe(
      'unscored_error',
    );
  });

  it('nothing recorded: null (not recorded), never scored', () => {
    expect(storedAssessmentStatus({ risk_score: 0, score_factors: { method: 'keyword_only' } as never })).toBeNull();
    expect(storedAssessmentStatus({ assessment_status: null, risk_score: 10, score_factors: null })).toBeNull();
    expect(storedAssessmentStatus({ assessment_status: 'something_else', risk_score: 10 })).toBeNull();
  });
});

describe('labels', () => {
  it('every unknown status is labelled Unknown, with a reason', () => {
    for (const status of ASSESSMENT_STATUSES) {
      if (isUnknownAssessment(status)) expect(ASSESSMENT_STATUS_LABEL[status]).toMatch(/^Unknown: .+/);
    }
    expect(ASSESSMENT_STATUS_LABEL.scored).toBe('Scored');
  });

  it('every event kind and every flag has words', () => {
    for (const kind of INTEGRITY_EVENT_KINDS) {
      expect(describeIntegrityEvent({ kind })).not.toBe(kind);
    }
    for (const flag of INTEGRITY_FLAGS) {
      expect(INTEGRITY_FLAG_LABEL[flag]).toBeTruthy();
      expect(INTEGRITY_FLAG_DESCRIPTION[flag]).toBeTruthy();
    }
  });

  it('an event is described from its kind and its reason; an unknown reason is shown as stored', () => {
    expect(describeIntegrityEvent({ kind: 'turn_unscored', reason: 'pipeline_exception' })).toBe(
      'Participant turn not scored: the crisis pipeline failed before the turn was scored',
    );
    expect(describeIntegrityEvent({ kind: 'sideband_gap', reason: 'later_reason' })).toBe(
      'Server detached from the call: later_reason',
    );
    expect(describeIntegrityEvent({ kind: 'later_kind', reason: null })).toBe('later_kind');
  });

  it('the owed-steer, unmonitored and ladder reasons have their own line (harness PRD rows 18 and 19)', () => {
    expect(describeIntegrityEvent({ kind: 'sideband_gap', reason: 'unmonitored' })).toBe(
      'Session unmonitored: no server instance held a monitoring connection for the declared time, on a session with risk on record or an owed safety steer',
    );
    expect(
      describeIntegrityEvent({ kind: 'pipeline_error_after_scoring', reason: 'safety_steer_never_injected' }),
    ).toBe('Safety steer never injected: a steer the crisis pipeline asked for never reached the model');
    expect(describeIntegrityEvent({ kind: 'ladder_not_confirmed', reason: 'server_check' })).toBe(
      "Risk ladder not confirmed: it was logged as complete, and the participant's answers on record do not confirm it",
    );
    expect(describeIntegrityEvent({ kind: 'risk_check_undelivered', reason: 'ladder_incomplete_at_end' })).toBe(
      'Risk ladder not complete: the session ended with the required ladder not complete',
    );
    expect(describeIntegrityEvent({ kind: 'risk_check_undelivered', reason: 'ladder_incomplete_past_window' })).toBe(
      'Risk ladder not complete: the required ladder was still not complete when its window ran out',
    );
    expect(describeIntegrityEvent({ kind: 'risk_check_undelivered', reason: 'ladder_incomplete_after_cap' })).toBe(
      'Risk ladder not complete: still not complete after the model had been asked three times; it is not asked again',
    );
    for (const reason of ['never_injected', 'steer_never_injected', 'unmonitored_gap', 'steer_debt_unread']) {
      expect(describeIntegrityEvent({ kind: 'handoff_incomplete_read', reason })).not.toContain(reason);
    }
    // The reasons that were there before read as they did.
    expect(describeIntegrityEvent({ kind: 'sideband_gap', reason: 'reconnect' })).toBe(
      'Server detached from the call: speech during the gap was not transcribed or scored',
    );
  });
});

describe('isUnscoredTurnEvent', () => {
  it('a turn with no score at all, a lost score row, and speech the vendor cut before any transcript', () => {
    expect(isUnscoredTurnEvent({ kind: 'turn_unscored', reason: 'scorer_exception' })).toBe(true);
    expect(isUnscoredTurnEvent({ kind: 'score_not_recorded', reason: 'insert_failed' })).toBe(true);
    expect(isUnscoredTurnEvent({ kind: 'vendor_cut_participant_turn', reason: 'untranscribed' })).toBe(true);
  });

  it('not a turn that was scored as far as it was heard, nor a session-level event', () => {
    expect(isUnscoredTurnEvent({ kind: 'vendor_cut_participant_turn', reason: 'in_flight' })).toBe(false);
    expect(isUnscoredTurnEvent({ kind: 'vendor_cut_assistant_turn', reason: 'content_close' })).toBe(false);
    expect(isUnscoredTurnEvent({ kind: 'handoff_incomplete_read', reason: 'wait_failed' })).toBe(false);
    expect(isUnscoredTurnEvent({ kind: 'sideband_gap', reason: 'reconnect' })).toBe(false);
  });
});

describe('flags and the list filter', () => {
  it('raisedIntegrityFlags lists the true ones in display order; null is none', () => {
    expect(raisedIntegrityFlags({ sideband_gap: true, vendor_cut: true, unscored_turn: false })).toEqual([
      'vendor_cut',
      'sideband_gap',
    ]);
    expect(raisedIntegrityFlags(null)).toEqual([]);
  });

  it('the filter is clean, any, or one flag; anything else is no filter', () => {
    expect(INTEGRITY_FILTERS).toEqual(['clean', 'any', ...INTEGRITY_FLAGS]);
    expect(parseIntegrityFilter('clean')).toBe('clean');
    expect(parseIntegrityFilter('any')).toBe('any');
    expect(parseIntegrityFilter('redaction_failed')).toBe('redaction_failed');
    expect(parseIntegrityFilter('any_flag; DROP TABLE x')).toBeNull();
    expect(parseIntegrityFilter(undefined)).toBeNull();
    expect(parseIntegrityFilter(['clean'])).toBeNull();
  });
});
