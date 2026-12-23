// Health strip (PRD S3): one pill per component on every admin page. Unknown is never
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
  it('always yields every component in the same order', () => {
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
      // The fixture carries no reading for the wave 3 components: a component
      // the server did not report is unknown, never ok.
      safety_switches: 'unknown',
      safety_writes: 'unknown',
      safety_jobs: 'unknown',
      output_guard: 'unknown',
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
      safety_switches: 'unknown',
      safety_writes: 'unknown',
      safety_jobs: 'unknown',
      output_guard: 'unknown',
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
    expect(
      explain({ component: 'paging', status: 'unknown', since: null, detail: 'configured_no_page_evidence' }),
    ).toMatch(/nothing shows that a page gets through.*Not known to work/);
  });

  it('safety switches: says the last values stay in force, and names the switches', () => {
    const at = (status: 'ok' | 'degraded' | 'unknown', detail: string | null) =>
      explain({ component: 'safety_switches', status, since: null, detail });
    expect(at('degraded', 'stale: unknown_turn_floor.enabled')).toMatch(
      /cannot be read.*keeps the last value.*\(stale: unknown_turn_floor\.enabled\)/,
    );
    expect(at('unknown', 'not_started')).toMatch(/not been loaded/);
    expect(at('ok', null)).toMatch(/read from the database within its time limit\.$/);
    expect(at('ok', 'refuse_until_read_off')).toMatch(/time limit\. .*will still accept participants/);
  });

  it('safety records: lost writes are counted, and an old loss is still shown when the last hour is clean', () => {
    const at = (status: 'ok' | 'degraded' | 'unknown', detail: string | null) =>
      explain({ component: 'safety_writes', status, since: null, detail });
    const lost = 'integrity_event: 3 writes lost since 2026-12-22T10:00:00.000Z';
    expect(at('degraded', lost)).toMatch(
      /could not be written in the last hour \(integrity_event: 3 writes lost since/,
    );
    expect(at('ok', lost)).toMatch(/No background safety record was lost in the last hour\. Earlier.*3 writes lost/);
    expect(at('ok', null)).toMatch(/has been lost since the server started/);
  });

  it('safety jobs: names the environment variable that switched a job off', () => {
    expect(
      explain({
        component: 'safety_jobs',
        status: 'degraded',
        since: null,
        detail: 'SOCKET_PG_ADAPTER=off: no page retry',
      }),
    ).toMatch(/switches off a background safety job \(SOCKET_PG_ADAPTER=off: no page retry\)/);
    expect(explain({ component: 'safety_jobs', status: 'ok', since: null, detail: null })).toMatch(/not switched off/);
  });

  it('safety jobs: a sweep that is not running is named, and is not blamed on the environment', () => {
    const said = explain({
      component: 'safety_jobs',
      status: 'degraded',
      since: null,
      detail: 'sweep_stalled: sideband_gap_watch; sweep_failing: page_retry',
    });
    expect(said).toMatch(/A background safety sweep is not running as it should/);
    expect(said).toMatch(/\(sweep_stalled: sideband_gap_watch; sweep_failing: page_retry\)/);
    expect(said).not.toMatch(/started with a setting/);
    expect(
      explain({
        component: 'safety_jobs',
        status: 'degraded',
        since: null,
        detail: 'sweep_not_started: sideband_gap_watch; SOCKET_PG_ADAPTER=off: no page retry',
      }),
    ).toMatch(/sweep is not running as it should, and this server was started with a setting/);
  });

  it('voice vendor: a gap watch that is not running is "not known", never "being monitored"', () => {
    const said = explain({
      component: 'vendor',
      status: 'unknown',
      since: null,
      detail: 'sideband_gap_watch_not_running',
    });
    expect(said).toMatch(/whether any voice session is unmonitored is not known/);
    expect(said).not.toMatch(/being monitored/);
  });

  it('safety switches: a malformed row, a lost row, an unsaved or too-old file and an expired kill list each get a sentence', () => {
    const at = (detail: string) => explain({ component: 'safety_switches', status: 'degraded', since: null, detail });
    expect(at('malformed: unknown_turn_floor.enabled')).toMatch(/not a valid switch setting and is read as off/);
    expect(at('malformed: unknown_turn_floor.enabled')).not.toMatch(/cannot be read from the database/);
    expect(at('row_missing: honest_endings.enabled')).toMatch(/was on has lost its row/);
    expect(at('last_known_good_not_saved')).toMatch(/could not be saved/);
    expect(at('never_read: a.enabled; last_known_good_too_old')).toMatch(
      /cannot be read from the database.*more than 24 hours old and were not used/,
    );
    expect(at('stale: features.disabled_tools; tool_kill_list_expired: features.disabled_tools')).toMatch(
      /tools are refused, except the safety tools, the safety plan, grounding, breathing and coping tools, and ending the session/,
    );
  });

  it('output guard: not in use is said plainly, and a failing screener is not "ok"', () => {
    const at = (status: 'ok' | 'degraded' | 'unknown', detail: string | null) =>
      explain({ component: 'output_guard', status, since: null, detail });
    expect(at('ok', 'not_in_use')).toMatch(/switched off, so nothing is being screened/);
    expect(at('degraded', 'rate_limit_backoff')).toMatch(
      /cannot screen what the assistant says.*\(rate_limit_backoff\)/,
    );
    // Only something that already went out unscreened: no claim about the screener now.
    const said = at('degraded', 'voice_screen_failed: 1 since 2026-12-22T10:00:00.000Z');
    expect(said).toMatch(/^In the last hour the assistant said something .* could not screen, and it was not withheld/);
    expect(said).not.toMatch(/cannot screen what/);
    expect(at('unknown', 'no_screen_since_start')).toMatch(/not yet known/);
    expect(at('ok', null)).toMatch(/are being screened/);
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

  it('renders every labelled pill with the status as a word and since when', () => {
    expect(html.match(/<li /g)).toHaveLength(COMPONENT_ORDER.length);
    expect(pill('safety_switches')).toMatch(/Safety switches:.*>unknown</);
    expect(pill('safety_writes')).toMatch(/Safety records:.*>unknown</);
    expect(pill('safety_jobs')).toMatch(/Safety jobs:.*>unknown</);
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
