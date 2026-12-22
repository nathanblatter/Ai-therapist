import { describe, it, expect } from 'vitest';
import { buildRiskTimeline, type RiskEntry } from './RiskTimeline';
import type { IntegrityEvent } from './SessionIntegrityPanel';

const row = (id: string, minute: number, over: Partial<RiskEntry> = {}): RiskEntry => ({
  history_id: id,
  risk_score: 0,
  severity: null,
  assessment_status: 'scored',
  score_factors: null,
  calculated_at: `2026-12-22T08:${String(minute).padStart(2, '0')}:00Z`,
  ...over,
});
const event = (id: string, minute: number, kind: string, reason: string | null = null): IntegrityEvent => ({
  event_id: id,
  message_id: null,
  kind,
  reason,
  occurred_at: `2026-12-22T08:${String(minute).padStart(2, '0')}:00Z`,
});

// Harness PRD S2: a turn the assessor could not score is UNKNOWN, never a
// blank and never a 0.
describe('buildRiskTimeline', () => {
  it('a scored turn stays a score, a real 0 included', () => {
    const points = buildRiskTimeline([row('1', 1), row('2', 2, { risk_score: 80, severity: 'high' })]);
    expect(points.map((p) => p.unknown)).toEqual([false, false]);
    expect(points.map((p) => p.entry?.risk_score)).toEqual([0, 80]);
  });

  it('an unscored turn is unknown with its reason, and its stored 0 is not a floor', () => {
    const [error, timeout] = buildRiskTimeline([
      row('1', 1, { assessment_status: 'unscored_error' }),
      row('2', 2, { assessment_status: 'unscored_timeout' }),
    ]);
    expect(error).toMatchObject({ unknown: true, floor: null, floorSeverity: null });
    expect(timeout).toMatchObject({ unknown: true, floor: null });
    if (!error.unknown || !timeout.unknown) throw new Error('expected unknown points');
    expect(error.reason).not.toBe('');
    expect(timeout.reason).toMatch(/timed out/i);
    expect(error.reason).not.toMatch(/^Unknown/);
  });

  it('a degraded fallback is unknown, keeping the screen-only floor and the severity stored with it', () => {
    const [point] = buildRiskTimeline([
      row('1', 1, { assessment_status: 'degraded_fallback', risk_score: 75, severity: 'high' }),
    ]);
    expect(point).toMatchObject({ unknown: true, floor: 75, floorSeverity: 'high' });
  });

  it('a row with nothing recorded is shown as its stored score (not claimed unknown)', () => {
    const [point] = buildRiskTimeline([row('1', 1, { assessment_status: null, risk_score: 30 })]);
    expect(point.unknown).toBe(false);
  });

  it('turns with no risk row at all are added from the integrity events, in time order', () => {
    const points = buildRiskTimeline(
      [row('1', 1), row('2', 5, { risk_score: 40, severity: 'medium' })],
      [
        event('7', 3, 'turn_unscored', 'pipeline_exception'),
        event('8', 6, 'vendor_cut_participant_turn', 'untranscribed'),
        event('9', 2, 'score_not_recorded', 'insert_failed'),
      ],
    );
    expect(points.map((p) => p.key)).toEqual(['h1', 'e9', 'e7', 'h2', 'e8']);
    expect(points.filter((p) => p.unknown).map((p) => p.entry)).toEqual([null, null, null]);
    const lost = points[2];
    if (!lost.unknown) throw new Error('expected an unknown point');
    expect(lost.reason).toBe('Participant turn not scored: the crisis pipeline failed before the turn was scored');
  });

  it('session-level events are not turns: no point for a gap, a hand-off or a turn scored as far as heard', () => {
    const points = buildRiskTimeline(
      [],
      [
        event('1', 1, 'sideband_gap', 'reconnect'),
        event('2', 2, 'handoff_incomplete_read', 'wait_timed_out'),
        event('3', 3, 'vendor_cut_assistant_turn', 'content_close'),
        event('4', 4, 'vendor_cut_participant_turn', 'in_flight'),
        event('5', 5, 'risk_check_undelivered', 'injection_failed'),
        event('6', 6, 'pipeline_error_after_scoring'),
      ],
    );
    expect(points).toEqual([]);
  });

  it('no history and no events: nothing to plot', () => {
    expect(buildRiskTimeline([])).toEqual([]);
  });
});
