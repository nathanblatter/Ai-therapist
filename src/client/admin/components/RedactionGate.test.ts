// Researcher redaction gate (harness PRD R3), what staff see: a withheld
// message or field always says it is withheld and why, an unknown count is
// never drawn as 0, and nothing renders when nothing is withheld (so the
// pages look as they did with the gate off).
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RawDerivedWithheldNote, RedactionHoldNote, redactionHoldLabel } from './RedactionWithheld';
import RedactionVerificationPanel, { unverifiedHeadline, type UnverifiedBreakdown } from './RedactionVerificationPanel';
import {
  REDACTION_HOLD_LABELS,
  REDACTION_HOLD_REASONS,
  REDACTION_HOLD_SHORT_LABELS,
} from '../../../shared/researcherRedactionGate';

const zero = Object.fromEntries(REDACTION_HOLD_REASONS.map((r) => [r, 0])) as UnverifiedBreakdown['sessionsByReason'];
const breakdown = (over: Partial<UnverifiedBreakdown> = {}): UnverifiedBreakdown => ({
  minAgeMinutes: 30,
  sessions: 0,
  sessionsByReason: zero,
  messagesByReason: zero,
  sessionsStillCrisisFlagged: 0,
  oldestEndedAt: null,
  ...over,
});
const panel = (unverified: UnverifiedBreakdown | null, gate_enabled = false) =>
  renderToStaticMarkup(
    createElement(RedactionVerificationPanel, {
      verification: { gate_enabled, unverified },
      formatDate: (s: string) => s,
    }),
  );

describe('a withheld message', () => {
  it('every reason has wording that says the text is withheld or pending verification', () => {
    for (const reason of REDACTION_HOLD_REASONS) {
      expect(REDACTION_HOLD_LABELS[reason]).toMatch(/^(Pending verification|Withheld): /);
      expect(REDACTION_HOLD_SHORT_LABELS[reason].length).toBeGreaterThan(0);
      expect(renderToStaticMarkup(createElement(RedactionHoldNote, { reason }))).toContain(
        REDACTION_HOLD_LABELS[reason],
      );
    }
  });

  it('a reason this build does not know is still shown as withheld', () => {
    expect(redactionHoldLabel('some_new_reason')).toBe('Pending verification');
  });

  it('no reason: nothing is rendered', () => {
    for (const reason of [null, undefined, '']) {
      expect(redactionHoldLabel(reason)).toBeNull();
      expect(renderToStaticMarkup(createElement(RedactionHoldNote, { reason }))).toBe('');
    }
  });
});

describe('a record with withheld fields', () => {
  it('names the fields', () => {
    const html = renderToStaticMarkup(
      createElement(RawDerivedWithheldNote, {
        marker: { fields: ['notes', 'risk_factors'], reason: 'raw_derived_not_redacted' },
      }),
    );
    expect(html).toContain('notes, risk_factors');
    expect(html).toContain('data-testid="redaction-withheld"');
  });

  it('no marker (gate off, or nothing withheld): nothing is rendered', () => {
    expect(renderToStaticMarkup(createElement(RawDerivedWithheldNote, {}))).toBe('');
    expect(renderToStaticMarkup(createElement(RawDerivedWithheldNote, { marker: null }))).toBe('');
    expect(
      renderToStaticMarkup(
        createElement(RawDerivedWithheldNote, { marker: { fields: [], reason: 'raw_derived_not_redacted' } }),
      ),
    ).toBe('');
  });
});

describe('the Data Retention panel', () => {
  it('unknown is said to be unknown, not 0', () => {
    expect(unverifiedHeadline({ gate_enabled: false, unverified: null })).toMatch(/unknown/);
    expect(panel(null)).toContain('this is not 0');
  });

  it('zero is said plainly', () => {
    expect(unverifiedHeadline({ gate_enabled: true, unverified: breakdown() })).toBe(
      '0 ended sessions hold unverified content',
    );
  });

  it('a count is broken down by reason, listing only reasons that occur', () => {
    const html = panel(
      breakdown({
        sessions: 4,
        sessionsByReason: { ...zero, redaction_failed: 3, leak_check_pending: 1 },
        messagesByReason: { ...zero, redaction_failed: 40, leak_check_pending: 2 },
      }),
    );
    expect(html).toContain('4 ended sessions hold content that is not verified for research use');
    expect(html).toContain(REDACTION_HOLD_SHORT_LABELS.redaction_failed);
    expect(html).toContain(REDACTION_HOLD_SHORT_LABELS.leak_check_pending);
    expect(html).not.toContain(REDACTION_HOLD_SHORT_LABELS.leak_flagged);
  });

  it('one session reads in the singular', () => {
    expect(unverifiedHeadline({ gate_enabled: false, unverified: breakdown({ sessions: 1 }) })).toMatch(
      /^1 ended session holds/,
    );
  });

  it('says whether researchers are being served the content', () => {
    expect(panel(breakdown({ sessions: 1 }), false)).toContain('gate is OFF');
    expect(panel(breakdown({ sessions: 1 }), true)).toContain('gate is ON');
  });
});
