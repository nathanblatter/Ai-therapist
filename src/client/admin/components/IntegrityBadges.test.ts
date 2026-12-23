import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import IntegrityBadges, { integritySummary, UNKNOWN_BADGE_CLASS } from './IntegrityBadges';
import { INTEGRITY_FLAGS, INTEGRITY_FLAG_LABEL } from '../../../shared/sessionIntegrity';

const none = Object.fromEntries(INTEGRITY_FLAGS.map((f) => [f, false]));

// Harness PRD R2: states that must never be confused (not recorded, clean,
// flagged, and recorded except for a flag whose column is not there yet).
describe('integritySummary', () => {
  it('no flags object (migration 141 not applied, or the read failed): not recorded, never clean', () => {
    expect(integritySummary(null)).toEqual({ state: 'not_recorded', badges: [], notRecorded: [] });
    expect(integritySummary(undefined)).toEqual({ state: 'not_recorded', badges: [], notRecorded: [] });
  });

  it('recorded and nothing raised: clean', () => {
    expect(integritySummary({ ...none, any_flag: false })).toEqual({ state: 'clean', badges: [], notRecorded: [] });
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

  it('no version record is a badge; nothing else is raised by it', () => {
    const flagged = integritySummary({ ...none, version_record_missing: true });
    expect(flagged.badges.map((b) => b.flag)).toEqual(['version_record_missing']);
    expect(flagged.badges[0].label).toBe('No version record');
  });

  it('an unconfirmed ladder has a badge of its own, not "Risk check undelivered"', () => {
    const flagged = integritySummary({ ...none, ladder_not_confirmed: true, any_flag: false });
    expect(flagged.badges.map((b) => b.label)).toEqual(['Risk ladder not confirmed']);
    // Before migration 162: said as not recorded, never as clean.
    expect(integritySummary({ ...none, ladder_not_confirmed: null }).notRecorded).toEqual(['ladder_not_confirmed']);
  });

  it('a flag whose column is not on this database (null) is "not recorded" for that flag, and the session is not clean', () => {
    expect(integritySummary({ ...none, version_record_missing: null })).toEqual({
      state: 'partly_recorded',
      badges: [],
      notRecorded: ['version_record_missing'],
    });
    // Alongside a raised flag it is still said.
    const both = integritySummary({ ...none, vendor_cut: true, version_record_missing: null });
    expect(both.state).toBe('flagged');
    expect(both.badges.map((b) => b.flag)).toEqual(['vendor_cut']);
    expect(both.notRecorded).toEqual(['version_record_missing']);
    // Recorded and false is clean, as before.
    expect(integritySummary({ ...none, version_record_missing: false }).state).toBe('clean');

    const html = renderToStaticMarkup(
      createElement(IntegrityBadges, { flags: { ...none, version_record_missing: null }, showClean: true }),
    );
    expect(html).toContain('No version record: not recorded');
    expect(html).not.toContain('No integrity flags');
    expect(html).not.toContain(UNKNOWN_BADGE_CLASS);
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
