// Researcher redaction gate (harness PRD R3, ai-therapist-491): allowlist
// projections for records that carry raw-derived free text.
//
// These records are written by a model (or a member of staff) reading the
// UNREDACTED conversation: a crisis event's risk_factors / notes /
// intervention_details, a risk score's score_factors (the assessor's
// reasoning, matched phrases), a quality judge's rationales and comments, a
// participant's verbatim answer to a suicide-assessment question, a feedback
// comment. None of them has a redacted copy and none is ever wiped, and the
// export codebook already says they "can quote content".
//
// Under the gate a researcher receives the structured part of each record
// (scores, categories, flags, enums, ids, times) and a `redaction_withheld`
// marker naming the fields that exist on the record and were not sent, so a
// reader can see that something is there and why they do not have it. Nothing
// is dropped silently. Redacting these texts instead (the other option the PRD
// allows) would add paid model calls and a stored redacted copy for every
// row, on a redaction model that is currently failing (ai-therapist-481); if
// that is built later it replaces the marker with the redacted text here.
//
// Same shape as the caseworker scrub (utils/tierScrub.ts): ALLOW lists, so a
// column added to one of these SELECT *-shaped queries later is withheld from
// a gated researcher until someone adds it here on purpose. The lists reuse
// the caseworker lists where the rule is the same.
import {
  CRISIS_EVENT_SUMMARY_FIELDS,
  INTERVENTION_SUMMARY_FIELDS,
  RISK_HISTORY_SUMMARY_FIELDS,
  RISK_CHECK_STEP_SUMMARY_FIELDS,
} from './tierScrub.js';
import { RAW_DERIVED_WITHHELD_REASON, type RedactionWithheldMarker } from '../../shared/researcherRedactionGate.js';

type Row = Record<string, unknown>;

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

/**
 * Keep only `allow`; name every other field that holds a value in the marker.
 * A row with nothing withheld gets no marker.
 */
export function gateProject(row: Row, allow: readonly string[], extra: Row = {}): Row {
  const out: Row = {};
  for (const field of allow) {
    if (field in row) out[field] = row[field];
  }
  Object.assign(out, extra);
  const withheld = Object.keys(row).filter((k) => !(k in out) && hasValue(row[k]));
  if (withheld.length > 0) {
    const marker: RedactionWithheldMarker = { fields: withheld.sort(), reason: RAW_DERIVED_WITHHELD_REASON };
    out.redaction_withheld = marker;
  }
  return out;
}

/** crisis_events: everything except risk_factors, intervention_details, notes. */
export function gateCrisisEvent(row: Row): Row {
  return gateProject(row, CRISIS_EVENT_SUMMARY_FIELDS);
}

/** intervention_actions: everything except action_details and notes. */
export function gateInterventionAction(row: Row): Row {
  return gateProject(row, INTERVENTION_SUMMARY_FIELDS);
}

// score_factors keys that are a code, a category or a flag. Everything else
// in the blob (llm_reasoning, keywords, llm_error, anything added later) is
// withheld.
const SCORE_FACTOR_SAFE_KEYS = [
  'method',
  'llm_context',
  'trajectory_trend',
  'context_wake',
  'third_party',
  'harm_to_others',
  'assessment_degraded',
] as const;

/** A value that can only be a code: a boolean, a number, or a short token
 *  with no spaces. A sentence never passes, whatever key it sits under. */
function isCodeValue(value: unknown): boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && /^[A-Za-z0-9_.:+-]{1,48}$/.test(value);
}

/** risk_score_history: scores, severity, status and times, plus the coded
 *  part of score_factors. */
export function gateRiskHistoryRow(row: Row): Row {
  const factors = row.score_factors;
  let safeFactors: Row | null = null;
  const withheldKeys: string[] = [];
  if (factors && typeof factors === 'object' && !Array.isArray(factors)) {
    safeFactors = {};
    for (const [key, value] of Object.entries(factors as Row)) {
      if ((SCORE_FACTOR_SAFE_KEYS as readonly string[]).includes(key) && isCodeValue(value)) safeFactors[key] = value;
      else if (hasValue(value)) withheldKeys.push(`score_factors.${key}`);
    }
  } else if (hasValue(factors)) {
    withheldKeys.push('score_factors');
  }
  const out = gateProject(row, RISK_HISTORY_SUMMARY_FIELDS, { score_factors: safeFactors });
  if (withheldKeys.length > 0) {
    const existing = (out.redaction_withheld as RedactionWithheldMarker | undefined)?.fields ?? [];
    out.redaction_withheld = {
      fields: [...existing, ...withheldKeys].sort(),
      reason: RAW_DERIVED_WITHHELD_REASON,
    } satisfies RedactionWithheldMarker;
  }
  return out;
}

/** risk_check_steps: which rung, the band, when. Never `answer`, the
 *  participant's own words on a suicide-assessment question. */
export function gateRiskCheckStep(row: Row): Row {
  return gateProject(row, RISK_CHECK_STEP_SUMMARY_FIELDS);
}

/** A ladder (db/riskCheck.queries RiskCheckLadder) with its steps scrubbed. */
export function gateRiskCheckLadder<T extends { steps: unknown[] }>(ladder: T): T {
  return { ...ladder, steps: ladder.steps.map((s) => gateRiskCheckStep(s as Row)) };
}

/**
 * session_evals: the scores, the judge, the version and the judge spread.
 * Each dimension's `rationale` and the row's `overall_comments` are the
 * judge's prose about the raw transcript and are withheld.
 */
export function gateSessionEval(row: Row): Row {
  const withheld: string[] = [];
  let rubric: Row | null = null;
  if (row.rubric && typeof row.rubric === 'object' && !Array.isArray(row.rubric)) {
    rubric = {};
    for (const [dimension, value] of Object.entries(row.rubric as Row)) {
      const v = (value ?? {}) as Row;
      rubric[dimension] = { score: typeof v.score === 'number' ? v.score : null };
      if (hasValue(v.rationale)) withheld.push(`rubric.${dimension}.rationale`);
    }
  }
  if (hasValue(row.overall_comments)) withheld.push('overall_comments');
  const out: Row = {
    eval_id: row.eval_id,
    session_id: row.session_id,
    rubric,
    overall_comments: null,
    judge_model: row.judge_model,
    prompt_version: row.prompt_version,
    created_at: row.created_at,
  };
  if ('judge_spread' in row) out.judge_spread = row.judge_spread;
  if (withheld.length > 0) {
    out.redaction_withheld = {
      fields: withheld.sort(),
      reason: RAW_DERIVED_WITHHELD_REASON,
    } satisfies RedactionWithheldMarker;
  }
  return out;
}

/**
 * session_feedback as shown beside a transcript: the ratings and times stay,
 * the participant's free-text `comments` is withheld (it has no redacted
 * copy). Null in, null out.
 */
export function gateSessionFeedback(feedback: Row | null | undefined): Row | null {
  if (!feedback) return null;
  const { comments, ...rest } = feedback;
  if (!hasValue(comments)) return { ...rest, comments: comments ?? null };
  return {
    ...rest,
    comments: null,
    redaction_withheld: { fields: ['comments'], reason: RAW_DERIVED_WITHHELD_REASON } satisfies RedactionWithheldMarker,
  };
}
