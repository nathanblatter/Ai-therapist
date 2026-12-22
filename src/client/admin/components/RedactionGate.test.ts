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

describe('System Config: last changed by', () => {
  it('who changed each key comes from the audit; who saved it last is shown beside it, not instead of it', async () => {
    const { default: ConfigChangeLog, configChangeRows } = await import('./ConfigChangeLog');
    const config = {
      // Saved by dr_c yesterday (the page saves every section), changed by nobody since auditing began.
      features: { value: {}, updated_at: '2026-12-21T10:00:00.000Z', updated_by: 'dr_c' },
      // Changed by dr_b, then re-saved unchanged by dr_c.
      researcher_redaction_gate: {
        value: { enabled: true },
        updated_at: '2026-12-21T10:00:00.000Z',
        updated_by: 'dr_c',
        last_change: { by: 'dr_b', at: '2026-12-20T10:00:00.000Z' },
      },
      crisis_alert: {
        value: {},
        updated_at: '2026-12-21T10:00:00.000Z',
        updated_by: 'dr_c',
        last_change: { by: 'dr_a', at: '2026-12-21T09:00:00.000Z' },
      },
      deployment_mode: { value: { mode: 'research' }, updated_at: null, updated_by: null },
      voices: { value: {}, updated_at: 'not a date', updated_by: '', last_change: { by: 'x', at: 'nope' } },
      junk: 'not an entry',
    };
    const rows = configChangeRows(config);
    expect(rows.map((r) => r.key)).toEqual([
      'crisis_alert',
      'researcher_redaction_gate',
      'features',
      'deployment_mode',
      'voices',
    ]);
    expect(rows[1]).toEqual({
      key: 'researcher_redaction_gate',
      changedAt: '2026-12-20T10:00:00.000Z',
      changedBy: 'dr_b',
      savedAt: '2026-12-21T10:00:00.000Z',
      savedBy: 'dr_c',
    });
    expect(rows[2]).toMatchObject({ changedAt: null, changedBy: null, savedBy: 'dr_c' });
    expect(rows[4]).toEqual({ key: 'voices', changedAt: null, changedBy: null, savedAt: null, savedBy: null });
    const html = renderToStaticMarkup(createElement(ConfigChangeLog, { config }));
    expect(html).toContain('Last changed by');
    expect(html.indexOf('crisis_alert')).toBeLessThan(html.indexOf('researcher_redaction_gate'));
    expect(html).toContain('dr_b');
    expect(html).toContain('No change recorded');
    expect(html).toContain('by dr_c');
  });

  it('renders nothing before the configuration has loaded', async () => {
    const { default: ConfigChangeLog, configChangeRows } = await import('./ConfigChangeLog');
    expect(configChangeRows(null)).toEqual([]);
    expect(renderToStaticMarkup(createElement(ConfigChangeLog, { config: null }))).toBe('');
  });
});

describe('Session Detail under the gate: the banner and a refused live room', () => {
  it('every basis a researcher can be served on has its own wording', async () => {
    const { redactionGateBannerText } = await import('./RedactionWithheld');
    const text = (basis: string, live_requires_duty = false, withheld_messages = 0) =>
      redactionGateBannerText({ basis, live_requires_duty, withheld_messages } as never);
    expect(text('crisis_response')).toMatch(/crisis flag/);
    expect(text('recent_high_risk')).toMatch(/high-risk reading/);
    expect(text('state_unknown')).toMatch(/could not be read/);
    expect(text('on_duty')).toMatch(/safety-monitoring duty/);
    expect(text('gated', true)).toMatch(/declare duty/);
    expect(text('gated', false, 2)).toMatch(/^2 messages are pending verification/);
    expect(text('gated', false, 1)).toMatch(/^1 message is pending verification/);
    expect(text('gated')).toBe('Every message shown here was redacted and verified.');
    const all = ['crisis_response', 'recent_high_risk', 'state_unknown', 'on_duty'].map((b) => text(b));
    expect(new Set(all).size).toBe(all.length);
  });

  it('a refused live room is said on the page, with why', async () => {
    const { LiveJoinDeniedNotice } = await import('./RedactionWithheld');
    const html = renderToStaticMarkup(createElement(LiveJoinDeniedNotice));
    expect(html).toContain('data-testid="live-join-denied"');
    expect(html).toContain('Live updates are off for this session');
    expect(html).toContain('safety-monitoring duty');
  });
});
