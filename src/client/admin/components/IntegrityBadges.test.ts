import { describe, it, expect } from 'vitest';
import { integritySummary, UNKNOWN_BADGE_CLASS } from './IntegrityBadges';
import { INTEGRITY_FLAGS, INTEGRITY_FLAG_LABEL } from '../../../shared/sessionIntegrity';

const none = Object.fromEntries(INTEGRITY_FLAGS.map((f) => [f, false]));

// Harness PRD R2: three states that must never be confused.
describe('integritySummary', () => {
  it('no flags object (migration 141 not applied, or the read failed): not recorded, never clean', () => {
    expect(integritySummary(null)).toEqual({ state: 'not_recorded', badges: [] });
    expect(integritySummary(undefined)).toEqual({ state: 'not_recorded', badges: [] });
  });

  it('recorded and nothing raised: clean', () => {
    expect(integritySummary({ ...none, any_flag: false })).toEqual({ state: 'clean', badges: [] });
  });

  it('one badge per raised flag, in the shared order, each with a label and an explanation', () => {
    const summary = integritySummary({ ...none, redaction_failed: true, vendor_cut: true });
    expect(summary.state).toBe('flagged');
    expect(summary.badges.map((b) => b.flag)).toEqual(['vendor_cut', 'redaction_failed']);
    for (const badge of summary.badges) {
      expect(badge.label).toBe(INTEGRITY_FLAG_LABEL[badge.flag]);
      expect(badge.title.length).toBeGreaterThan(10);
    }
  });

  it('a count above one is shown on the badge', () => {
    const summary = integritySummary({
      ...none,
      unscored_turn: true,
      n_unscored_turns: 3,
      assessor_degraded: true,
      n_degraded_turns: 1,
    });
    expect(summary.badges.map((b) => b.label)).toEqual([
      `${INTEGRITY_FLAG_LABEL.unscored_turn} (3)`,
      INTEGRITY_FLAG_LABEL.assessor_degraded,
    ]);
  });

  it('every flag can be shown', () => {
    const all = Object.fromEntries(INTEGRITY_FLAGS.map((f) => [f, true]));
    expect(integritySummary(all).badges).toHaveLength(INTEGRITY_FLAGS.length);
  });
});

describe('the unknown colour', () => {
  it('is not one of the risk-band colours (red, amber, green) nor the grey of "none"', () => {
    expect(UNKNOWN_BADGE_CLASS).toMatch(/violet/);
    expect(UNKNOWN_BADGE_CLASS).not.toMatch(/red|amber|yellow|orange|green|gray|slate/);
  });
});
