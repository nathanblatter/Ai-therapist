// Health strip (PRD S3): five pills on every admin page. Unknown is never
// drawn as ok, and the status is in the words, not only the colour.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HealthStripView,
  pillsFor,
  formatSince,
  explain,
  COMPONENT_ORDER,
  type ComponentHealth,
  type HarnessHealth,
} from './HealthStrip';

const HEALTH: HarnessHealth = {
  status: 'degraded',
  checkedAt: '2026-12-22T18:00:00.000Z',
  components: [
    { component: 'risk_assessor', status: 'ok', since: '2026-12-22T17:00:00.000Z', detail: null },
    { component: 'redaction', status: 'degraded', since: '2026-12-14T03:00:00.000Z', detail: 'other:model_not_found' },
    { component: 'paging', status: 'degraded', since: '2026-12-22T16:00:00.000Z', detail: 'no_channel_configured' },
    { component: 'vendor', status: 'unknown', since: '2026-12-22T16:00:00.000Z', detail: 'no_session_since_start' },
    { component: 'version_record', status: 'ok', since: '2026-12-22T16:30:00.000Z', detail: null },
  ],
};

const statuses = (pills: ComponentHealth[]) => Object.fromEntries(pills.map((p) => [p.component, p.status]));

describe('pillsFor', () => {
  it('always yields the five components in the same order', () => {
    for (const pills of [pillsFor(null, false), pillsFor(HEALTH, false), pillsFor(HEALTH, true)]) {
      expect(pills.map((p) => p.component)).toEqual(COMPONENT_ORDER);
    }
  });

  it('passes the server reading through', () => {
    expect(statuses(pillsFor(HEALTH, false))).toEqual({
      risk_assessor: 'ok',
      redaction: 'degraded',
      paging: 'degraded',
      vendor: 'unknown',
      version_record: 'ok',
    });
  });

  it('before the first reading, and when the reading cannot be fetched, every pill is unknown', () => {
    expect(new Set(Object.values(statuses(pillsFor(null, false))))).toEqual(new Set(['unknown']));
    // A failed poll does not keep showing the last good reading.
    const failed = pillsFor(HEALTH, true);
    expect(new Set(Object.values(statuses(failed)))).toEqual(new Set(['unknown']));
    expect(failed[0].detail).toBe('strip_unreachable');
    expect(failed[0].since).toBeNull();
  });

  it('a component the server left out, or a status it does not know, is unknown, never ok', () => {
    const partial: HarnessHealth = {
      ...HEALTH,
      components: [
        HEALTH.components[0],
        { component: 'paging', status: 'fine' as unknown as 'ok', since: null, detail: null },
      ],
    };
    expect(statuses(pillsFor(partial, false))).toEqual({
      risk_assessor: 'ok',
      redaction: 'unknown',
      paging: 'unknown',
      vendor: 'unknown',
      version_record: 'unknown',
    });
  });
});

describe('formatSince', () => {
  const now = new Date(2026, 11, 22, 18, 0, 0);
  it('gives the time for today and the date for an earlier day', () => {
    expect(formatSince(new Date(2026, 11, 22, 14, 5, 0).toISOString(), now)).toMatch(/^since 14:05$/);
    expect(formatSince(new Date(2026, 11, 14, 3, 0, 0).toISOString(), now)).toMatch(/^since .*14.*, 03:00$/);
  });
  it('is empty when since is missing or not a date', () => {
    expect(formatSince(null, now)).toBe('');
    expect(formatSince('not a date', now)).toBe('');
  });
});

describe('explain', () => {
  it('says what a degraded reading means for the work, with the error class', () => {
    const [assessor, redaction, paging, vendor] = [
      { component: 'risk_assessor', status: 'degraded', since: null, detail: 'quota' },
      HEALTH.components[1],
      HEALTH.components[2],
      { component: 'vendor', status: 'degraded', since: null, detail: 'mint:timeout' },
    ] as ComponentHealth[];
    expect(explain(assessor)).toMatch(/keyword screen only \(quota\)/);
    expect(explain(redaction)).toMatch(/without a redacted transcript \(other:model_not_found\)/);
    expect(explain(paging)).toMatch(/every page is skipped/);
    expect(explain(vendor)).toMatch(/failing \(mint:timeout\)/);
    expect(
      explain({ component: 'paging', status: 'degraded', since: null, detail: 'not_delivered: imessage:http_502' }),
    ).toMatch(/NOT delivered/);
  });

  it('says why an unknown reading is unknown', () => {
    expect(explain(HEALTH.components[3])).toMatch(/not yet known/);
    expect(explain(pillsFor(HEALTH, true)[0])).toMatch(/could not be fetched/);
  });

  it('version record: says sessions are starting without one, and that unknown is not ok', () => {
    const at = (status: ComponentHealth['status'], detail: string | null) =>
      explain({ component: 'version_record', status, since: null, detail });
    expect(at('degraded', 'capture_failed')).toMatch(/starting without a version record.*capture.*failing/);
    expect(at('degraded', 'migration_missing')).toMatch(/migration 140/);
    expect(at('unknown', 'no_capture_since_start')).toMatch(/not yet known/);
    expect(at('ok', null)).toMatch(/recording/);
  });

  it('does not call configured-but-unexercised paging proven', () => {
    expect(explain({ component: 'paging', status: 'ok', since: null, detail: 'configured_no_recent_page' })).toMatch(
      /delivery has not been exercised/,
    );
  });
});

describe('HealthStripView', () => {
  const html = renderToStaticMarkup(
    createElement(HealthStripView, { pills: pillsFor(HEALTH, false), now: new Date(2026, 11, 22, 18, 0, 0) }),
  );
  const pill = (component: string) => {
    const match = html.match(new RegExp(`<li[^>]*data-component="${component}"[^>]*>.*?</li>`));
    if (!match) throw new Error(`no pill for ${component}`);
    return match[0];
  };

  it('renders five labelled pills with the status as a word and since when', () => {
    expect(html.match(/<li /g)).toHaveLength(5);
    expect(pill('version_record')).toMatch(/Version record:.*>ok<.*since/);
    expect(pill('risk_assessor')).toMatch(/Risk assessor:.*>ok<.*since/);
    expect(pill('redaction')).toMatch(/Redaction:.*>degraded<.*since/);
    expect(pill('paging')).toMatch(/Paging:.*>degraded<.*since/);
    expect(pill('vendor')).toMatch(/Voice vendor:.*>unknown<.*since/);
    expect(html).toContain('aria-label="System health"');
  });

  it('draws ok, degraded and unknown three different ways (class and icon), none by colour alone', () => {
    const cls = (component: string) => /class="([^"]*)"/.exec(pill(component))?.[1] ?? '';
    const icon = (component: string) => /<svg[^>]*>(.*?)<\/svg>/.exec(pill(component))?.[1] ?? '';
    const [ok, degraded, unknown] = ['risk_assessor', 'redaction', 'vendor'];
    expect(new Set([cls(ok), cls(degraded), cls(unknown)]).size).toBe(3);
    expect(icon(ok)).not.toBe('');
    expect(new Set([icon(ok), icon(degraded), icon(unknown)]).size).toBe(3);
    expect(cls(unknown)).toContain('border-dashed');
    // Paging and redaction are both degraded: same treatment.
    expect(cls('paging')).toBe(cls(degraded));
  });

  it('announces degraded components to screen readers', () => {
    expect(html).toMatch(/role="status" aria-live="polite">Redaction degraded\. Paging degraded\.</);
  });

  it('contains no emoji', () => {
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
