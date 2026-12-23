// Is a session's standing crisis flag ONLY the unknown-turn floor's
// (harness PRD S5, services/unknownTurnFloor.ts)? One SQL condition, so that
// every reader that needs the answer asks the same question.
//
// The floor flags a session medium because a turn could NOT be assessed. That
// is a reason to look, not a finding: read back as "this session is flagged
// medium", it would outlive the outage and act as risk nobody found.
//
// True only when all of this is on record. Anything missing or unclear is
// false, "a real flag":
//   - the session is flagged MEDIUM (the floor never writes high);
//   - the flag that stands was written by the floor (its event carries the
//     floor's factor and is not older than the session's crisis_flagged_at);
//   - since staff last cleared the session, nothing else flagged it or changed
//     its risk: no such event without the floor's factor (a scored turn, a
//     person, a hand-off stamp, the output guard);
//   - and no turn since then has a risk score of medium or above. A scored
//     medium turn in a session already at medium writes no event of its own,
//     and an unknown turn's row holds what the screens gave it, never the
//     floor score.
import { RISK_BANDS } from '../../shared/riskBands.js';

/** `ts`: the alias (or name) of therapy_sessions. `factorParam`: the
 *  placeholder that carries UNKNOWN_FLOOR_FACTOR. */
export function floorOnlyFlagSql(ts: string, factorParam: string): string {
  const byFloor = (ce: string) => `COALESCE(${ce}.risk_factors @> jsonb_build_array(${factorParam}::text), FALSE)`;
  const sinceCleared = (at: string) => `(${ts}.crisis_unflagged_at IS NULL OR ${at} > ${ts}.crisis_unflagged_at)`;
  return `COALESCE(
      ${ts}.crisis_flagged IS TRUE
      AND ${ts}.crisis_severity = 'medium'
      AND EXISTS (SELECT 1 FROM crisis_events floor_ce
                   WHERE floor_ce.session_id = ${ts}.session_id
                     AND floor_ce.event_type = 'flagged'
                     AND floor_ce.created_at >= ${ts}.crisis_flagged_at
                     AND ${byFloor('floor_ce')})
      AND NOT EXISTS (SELECT 1 FROM crisis_events real_ce
                       WHERE real_ce.session_id = ${ts}.session_id
                         AND real_ce.event_type IN ('flagged', 'severity_changed', 'risk_score_updated')
                         AND ${sinceCleared('real_ce.created_at')}
                         AND NOT ${byFloor('real_ce')})
      AND NOT EXISTS (SELECT 1 FROM risk_score_history real_h
                       WHERE real_h.session_id = ${ts}.session_id
                         AND real_h.risk_score >= ${RISK_BANDS.medium}
                         AND ${sinceCleared('real_h.calculated_at')}),
      FALSE)`;
}
