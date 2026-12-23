// Health strip (PRD S3): shown under the header on every admin page. One pill
// per harness component staff rely on during a session (risk assessor,
// redaction, on-call paging, voice vendor, version record, safety switches,
// safety records, safety jobs, output guard), each reading ok, degraded or
// unknown, with since when.
//
// Unknown is its own state and never drawn as ok: a component that has not
// been exercised since the server started, a reading that failed, and a strip
// that could not reach the server all read "unknown". Status is carried by
// the word and the icon as well as the colour.
//
// Reads GET /admin/api/health every POLL_MS, and again at once when the server
// announces a component going down or coming back (the `system:*` events the
// assessor, redaction, paging and vendor health modules send to the researcher
// room; other roles get the same change on the next poll).
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, HelpCircle } from 'react-feather';
import { getJson } from '../../shared/http';
import { useSocket } from '../hooks/useSocket';

export type HealthStatus = 'ok' | 'degraded' | 'unknown';
export type HealthComponentName =
  | 'risk_assessor'
  | 'redaction'
  | 'paging'
  | 'vendor'
  | 'version_record'
  | 'safety_switches'
  | 'safety_writes'
  | 'safety_jobs'
  | 'output_guard';

export interface ComponentHealth {
  component: HealthComponentName;
  status: HealthStatus;
  since: string | null;
  detail: string | null;
  source?: 'process' | 'database' | 'config';
}

export interface HarnessHealth {
  status: HealthStatus;
  components: ComponentHealth[];
  checkedAt: string;
}

/** How often the strip re-reads. */
export const POLL_MS = 30_000;

/** Server events that mean a reading has just changed. */
export const HEALTH_EVENTS = [
  'system:health-degraded',
  'system:health-restored',
  'system:risk-assessment-degraded',
  'system:risk-assessment-restored',
  'system:redaction-degraded',
  'system:redaction-restored',
  'system:on-call-paging-failed',
] as const;

export const COMPONENT_ORDER: HealthComponentName[] = [
  'risk_assessor',
  'redaction',
  'paging',
  'vendor',
  'version_record',
  'safety_switches',
  'safety_writes',
  'safety_jobs',
  'output_guard',
];

export const COMPONENT_LABEL: Record<HealthComponentName, string> = {
  risk_assessor: 'Risk assessor',
  redaction: 'Redaction',
  paging: 'Paging',
  vendor: 'Voice vendor',
  version_record: 'Version record',
  safety_switches: 'Safety switches',
  safety_writes: 'Safety records',
  safety_jobs: 'Safety jobs',
  output_guard: 'Output guard',
};

/**
 * The pills to draw, always all of them and always in the same order. A
 * component the server did not report, or any component when the reading
 * could not be fetched, is unknown: a missing reading is never ok.
 */
export function pillsFor(health: HarnessHealth | null, fetchFailed: boolean): ComponentHealth[] {
  return COMPONENT_ORDER.map((component) => {
    const found = health?.components.find((c) => c.component === component);
    if (fetchFailed || !found) {
      return {
        component,
        status: 'unknown',
        since: null,
        detail: fetchFailed ? 'strip_unreachable' : health ? 'not_reported' : 'checking',
      };
    }
    const status: HealthStatus = found.status === 'ok' || found.status === 'degraded' ? found.status : 'unknown';
    return { ...found, status };
  });
}

/** "since 14:05" for today, "since Dec 14, 14:05" otherwise; '' when unknown. */
export function formatSince(since: string | null, now: Date = new Date()): string {
  if (!since) return '';
  const at = new Date(since);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (at.toDateString() === now.toDateString()) return `since ${time}`;
  return `since ${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** One plain sentence for the tooltip and for screen readers: what the
 *  reading means, with the error class in brackets when there is one. */
export function explain(pill: ComponentHealth): string {
  const { component, status, detail } = pill;
  const cls = detail ? ` (${detail})` : '';
  if (detail === 'strip_unreachable') return 'The health reading could not be fetched from the server.';
  if (detail === 'checking') return 'Checking.';
  if (detail === 'not_reported' || detail === 'health_read_failed') return 'The server could not read this component.';
  switch (component) {
    case 'risk_assessor':
      if (status === 'degraded') {
        return `The AI risk assessor is failing: turns are scored by the keyword screen only${cls}.`;
      }
      if (status === 'unknown') return 'No turn has been assessed since the server started, so this is not yet known.';
      return 'The AI risk assessor is answering.';
    case 'redaction':
      if (status === 'degraded') {
        return detail === 'backlog'
          ? 'Ended sessions are waiting for a redacted transcript. See Data Retention.'
          : `Session redaction is failing: ended sessions are left without a redacted transcript${cls}.`;
      }
      if (status === 'unknown') {
        return 'No session has been redacted since the server started, and the backlog could not be read.';
      }
      return detail === 'no_backlog'
        ? 'No ended session is waiting for redaction.'
        : 'Session redaction jobs are succeeding.';
    case 'paging':
      if (detail === 'disabled') return 'On-call paging is switched off in System Config: no page is sent.';
      if (detail === 'no_on_call_phone') return 'No on-call phone is set: every page is skipped.';
      if (detail === 'no_channel_configured') {
        return 'No paging channel is configured in this environment: every page is skipped.';
      }
      if (detail === 'configured_no_page_evidence') {
        return 'Paging is configured, but nothing shows that a page gets through: none was sent in the last 30 days. Not known to work.';
      }
      if (detail === 'page_history_unreadable') return 'Paging is configured, but recent pages could not be read.';
      if (status === 'degraded') {
        return detail?.startsWith('channel_failed')
          ? `The last page went out, but one channel failed${cls}.`
          : `The last page was NOT delivered${cls}. Watch the dashboard.`;
      }
      if (status === 'unknown') return 'Paging could not be checked.';
      return 'The last page was accepted on every channel.';
    case 'vendor':
      if (detail?.includes('sideband_gap_watch_not_running')) {
        return status === 'degraded'
          ? `The voice vendor connection is failing, and the check for unmonitored voice sessions is not running${cls}.`
          : 'The check for unmonitored voice sessions is not running, so whether any voice session is unmonitored is not known. See Safety jobs.';
      }
      if (status === 'degraded') return `The voice vendor connection is failing${cls}.`;
      if (status === 'unknown') {
        return 'No voice session has started since the server started, so this is not yet known.';
      }
      return 'Voice sessions are starting and being monitored.';
    case 'version_record':
      if (status === 'degraded') {
        return detail === 'migration_missing'
          ? 'Sessions are starting without a version record: the record table is not on this database (migration 140).'
          : `Sessions are starting without a version record: the capture at session start is failing${cls}.`;
      }
      if (status === 'unknown') {
        return 'No session has started since the server started, so whether its configuration is recorded is not yet known.';
      }
      return 'Each session start is recording the models, prompts and switches it ran under.';
    case 'safety_switches':
      if (status === 'degraded') {
        // What the server names beyond "cannot be read", each in a sentence.
        const notes: string[] = [];
        if (detail?.includes('malformed:')) {
          notes.push('A switch row holds a value that is not a valid switch setting and is read as off.');
        }
        if (detail?.includes('row_missing:')) {
          notes.push('A switch that was on has lost its row and is read as off.');
        }
        if (detail?.includes('last_known_good_not_saved')) {
          notes.push(
            'The last known values could not be saved: a restart during a database outage would not have them.',
          );
        }
        if (detail?.includes('last_known_good_too_old')) {
          notes.push('The saved values were more than 24 hours old and were not used.');
        }
        if (detail?.includes('tool_kill_list_expired')) {
          notes.push(
            'The list of disabled tools has not been confirmed for over 10 minutes: tools are refused, except the safety tools, the safety plan, grounding, breathing and coping tools, and ending the session.',
          );
        }
        const unread = Boolean(detail && /(^|; )(never_read|stale): /.test(detail));
        if (notes.length > 0 && !unread) return `${notes.join(' ')}${cls}`;
        return `Safety switches cannot be read from the database. Each keeps the last value that was read, or its default if it was never read.${notes.length ? ` ${notes.join(' ')}` : ''}${cls}`;
      }
      if (status === 'unknown') return 'The safety switches have not been loaded by this server.';
      return `Every safety switch has been read from the database within its time limit.${
        detail?.includes('refuse_until_read_off')
          ? ' If this server restarts and cannot read them, it will still accept participants (REFUSE_UNTIL_SWITCHES_READ is off).'
          : ''
      }`;
    case 'safety_writes':
      if (status === 'degraded') {
        return `Background safety records could not be written in the last hour${cls}. What they would have recorded is missing.`;
      }
      if (status === 'unknown') return 'Background safety records could not be checked.';
      return detail
        ? `No background safety record was lost in the last hour. Earlier since the server started${cls}.`
        : 'No background safety record has been lost since the server started.';
    case 'safety_jobs':
      if (status === 'degraded') {
        const sweep = Boolean(detail && /sweep_(not_started|stalled|failing): /.test(detail));
        const env = Boolean(detail && /[A-Z_]{4,}(=| is set)/.test(detail));
        if (sweep && !env) {
          return `A background safety sweep is not running as it should: it was never started, has stopped, or fails every time${cls}. What it would have caught is not being caught.`;
        }
        if (sweep) {
          return `A background safety sweep is not running as it should, and this server was started with a setting that switches off a background safety job${cls}.`;
        }
        return `This server was started with a setting that switches off a background safety job${cls}.`;
      }
      if (status === 'unknown') return 'The background safety jobs could not be checked.';
      return 'The background safety sweeps are running, and page retries, the backstop sweep and the re-score sweep are not switched off by the environment.';
    case 'output_guard':
      if (detail === 'not_in_use') return 'The output content guard is switched off, so nothing is being screened.';
      if (status === 'degraded') {
        // Only what already went out unscreened, not the screener now.
        if (detail && /^(unscreened_crisis_reply|voice_screen_failed): /.test(detail)) {
          return `In the last hour the assistant said something the output content guard could not screen, and it was not withheld${cls}.`;
        }
        return `The output content guard cannot screen what the assistant says: the moderation check is failing or has run out of its budget${cls}.`;
      }
      if (status === 'unknown') {
        return 'No assistant reply has been screened since the server started, so this is not yet known.';
      }
      return 'Assistant replies are being screened.';
  }
}

const STYLE: Record<HealthStatus, { pill: string; Icon: typeof CheckCircle }> = {
  ok: { pill: 'border-green-300 bg-green-50 text-green-900', Icon: CheckCircle },
  degraded: { pill: 'border-red-500 bg-red-100 text-red-900 font-semibold', Icon: AlertTriangle },
  unknown: { pill: 'border-dashed border-gray-500 bg-gray-100 text-gray-800', Icon: HelpCircle },
};

/** Presentational: the strip for a given set of pills. */
export function HealthStripView({ pills, now }: { pills: ComponentHealth[]; now?: Date }) {
  return (
    <div
      className="flex items-center gap-2 px-3 sm:px-4 py-1.5 bg-surface border-b border-gray-300 text-xs"
      role="group"
      aria-label="System health"
      data-testid="health-strip"
    >
      <span className="hidden sm:inline shrink-0 font-semibold text-ink-muted">Health</span>
      {/* Wraps on a narrow screen: a degraded pill is never scrolled out of sight. */}
      <ul className="flex flex-wrap items-center gap-x-2 gap-y-1 m-0 p-0 list-none">
        {pills.map((pill) => {
          const { pill: cls, Icon } = STYLE[pill.status];
          const since = formatSince(pill.since, now);
          const sentence = explain(pill);
          return (
            <li
              key={pill.component}
              className={`flex items-center gap-1.5 shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 ${cls}`}
              title={sentence}
              data-component={pill.component}
              data-status={pill.status}
            >
              <Icon size={13} aria-hidden="true" className="shrink-0" />
              <span>{COMPONENT_LABEL[pill.component]}:</span>
              <span className={pill.status === 'ok' ? '' : 'uppercase tracking-wide'}>{pill.status}</span>
              {since && <span className="font-normal opacity-80">{since}</span>}
              <span className="sr-only">. {sentence}</span>
            </li>
          );
        })}
      </ul>
      {/* Announces a component going down (or coming back) without re-reading the whole strip. */}
      <span className="sr-only" role="status" aria-live="polite">
        {pills
          .filter((p) => p.status === 'degraded')
          .map((p) => `${COMPONENT_LABEL[p.component]} degraded.`)
          .join(' ')}
      </span>
    </div>
  );
}

export default function HealthStrip() {
  const [health, setHealth] = useState<HarnessHealth | null>(null);
  const [fetchFailed, setFetchFailed] = useState(false);
  const { socket } = useSocket();
  const alive = useRef(true);

  const load = useCallback(() => {
    getJson<HarnessHealth>('/admin/api/health')
      .then((data) => {
        if (!alive.current) return;
        setHealth(data);
        setFetchFailed(false);
      })
      .catch(() => {
        // A strip that cannot read is unknown, not the last good reading.
        if (alive.current) setFetchFailed(true);
      });
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!socket) return;
    for (const event of HEALTH_EVENTS) socket.on(event, load);
    return () => {
      for (const event of HEALTH_EVENTS) socket.off(event, load);
    };
  }, [socket, load]);

  return <HealthStripView pills={pillsFor(health, fetchFailed)} />;
}
