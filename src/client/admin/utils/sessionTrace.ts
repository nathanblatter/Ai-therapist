// The session trace page (harness PRD S1), the parts that are not React:
// which lines a filter keeps, where a key press moves the focus, how a time
// and a record are written, and the deep link to one event. Kept here so they
// run in the node test environment (the admin client has no component tests).
import {
  TRACE_LANES,
  type SessionTrace,
  type TraceCausalLink,
  type TraceEvent,
  type TraceLane,
} from '../../../shared/sessionTrace';

// ---- deep link ----------------------------------------------------------------

/** Characters an event id is made of: `<table>:<row id>[:<part>]`. */
const EVENT_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/** The event a `#session=<id>&event=<event id>` link names, or null. */
export function traceEventFromHash(hash: string): string | null {
  const match = /[#&]event=([^&]+)/.exec(hash);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return EVENT_ID.test(id) ? id : null;
}

/** The link that opens a session's trace on one event. */
export function traceEventLink(origin: string, sessionId: string, eventId: string): string {
  return `${origin}/admin#session=${encodeURIComponent(sessionId)}&event=${encodeURIComponent(eventId)}`;
}

/** The request for a trace window. `around` asks for the page holding an event. */
export function traceUrl(
  sessionId: string,
  window: { offset?: number; limit?: number; around?: string | null } = {},
): string {
  const params = new URLSearchParams();
  if (window.limit !== undefined) params.set('limit', String(window.limit));
  if (window.around) params.set('around', window.around);
  else if (window.offset) params.set('offset', String(window.offset));
  const query = params.toString();
  return `/admin/api/sessions/${encodeURIComponent(sessionId)}/trace${query ? `?${query}` : ''}`;
}

// ---- filters ------------------------------------------------------------------

export interface TraceFilter {
  /** Lanes shown. */
  lanes: ReadonlySet<TraceLane>;
  /** Only what is unknown or not recorded. */
  unknownOnly: boolean;
  /** Only the reviewer's short view: the flagged turn, what was shown, who was paged, why it ended. */
  keyOnly: boolean;
}

export const ALL_LANES: ReadonlySet<TraceLane> = new Set(TRACE_LANES);

export const DEFAULT_TRACE_FILTER: TraceFilter = { lanes: ALL_LANES, unknownOnly: false, keyOnly: false };

/**
 * The lines a filter keeps, in their order. A line named in `keep` (the one a
 * deep link or the causal chain points at) is always kept, so following a
 * link never lands on nothing. Session boundaries are kept whenever anything
 * of their session is, so a filtered story still shows where one session
 * stops and the next starts.
 */
export function filterTraceEvents(events: TraceEvent[], filter: TraceFilter, keep: string | null = null): TraceEvent[] {
  const passes = (e: TraceEvent): boolean => {
    if (e.id === keep) return true;
    if (!filter.lanes.has(e.lane)) return false;
    if (filter.unknownOnly && !e.unknown && e.certainty !== 'not_recorded') return false;
    if (filter.keyOnly && !e.salient) return false;
    return true;
  };
  const kept = events.filter(passes);
  const sessionsShown = new Set(kept.map((e) => e.sessionId));
  const boundaries = events.filter((e) => e.kind === 'session_started' && sessionsShown.has(e.sessionId) && !passes(e));
  if (boundaries.length === 0) return kept;
  return [...kept, ...boundaries].sort((a, b) => a.seq - b.seq);
}

/** Toggle one lane. Turning the last one off shows every lane again: an empty page is never a filter result. */
export function toggleLane(lanes: ReadonlySet<TraceLane>, lane: TraceLane): ReadonlySet<TraceLane> {
  const next = new Set(lanes);
  if (next.has(lane)) next.delete(lane);
  else next.add(lane);
  return next.size === 0 ? ALL_LANES : next;
}

/** Show one lane alone; asked again of the lane that is already alone, show them all. */
export function soloLane(lanes: ReadonlySet<TraceLane>, lane: TraceLane): ReadonlySet<TraceLane> {
  return lanes.size === 1 && lanes.has(lane) ? ALL_LANES : new Set([lane]);
}

export const isFiltered = (filter: TraceFilter): boolean =>
  filter.unknownOnly || filter.keyOnly || filter.lanes.size !== TRACE_LANES.length;

// ---- keyboard -----------------------------------------------------------------

/**
 * Where the focus goes in a list of `length` lines when `key` is pressed on
 * line `current`; null when the key does not move it. Arrow keys and j/k step,
 * Home/End jump to the ends, PageUp/PageDown move ten lines.
 */
export function nextTraceIndex(current: number, key: string, length: number): number | null {
  if (length <= 0) return null;
  const clamp = (n: number): number => Math.max(0, Math.min(length - 1, n));
  switch (key) {
    case 'ArrowDown':
    case 'j':
      return clamp(current + 1);
    case 'ArrowUp':
    case 'k':
      return clamp(current - 1);
    case 'PageDown':
      return clamp(current + 10);
    case 'PageUp':
      return clamp(current - 10);
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return null;
  }
}

/** The next (or previous) line that is unknown or not recorded, wrapping; null when there is none. */
export function nextUnknownIndex(events: TraceEvent[], current: number, direction: 1 | -1 = 1): number | null {
  const n = events.length;
  for (let step = 1; step <= n; step++) {
    const i = (((current + direction * step) % n) + n) % n;
    if (events[i].unknown || events[i].certainty === 'not_recorded') return i;
  }
  return null;
}

// ---- words --------------------------------------------------------------------

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** HH:MM:SS in the viewer's time zone; "no time" for a line that has none. */
export function formatTraceTime(at: string | null): string {
  if (!at) return 'no time';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return 'no time';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** "+0:47" / "+1:02:03" since the session started; '' when either time is missing. */
export function sinceSessionStart(at: string | null, startedAt: string | null): string {
  if (!at || !startedAt) return '';
  const ms = new Date(at).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms)) return '';
  const sign = ms < 0 ? '-' : '+';
  const s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${sign}${h}:${pad(m)}:${pad(s % 60)}` : `${sign}${m}:${pad(s % 60)}`;
}

export const CLOCK_NOTE: Record<TraceEvent['clock'], string> = {
  server: 'Server clock',
  browser: "Participant's browser clock (can be skewed against the server's; placed inside its own session)",
  none: 'No time of its own: placed after the line it is about',
};

export const CERTAINTY_LABEL: Record<TraceEvent['certainty'], string> = {
  recorded: 'Recorded',
  derived: 'Derived',
  not_recorded: 'Not recorded',
};

export const CERTAINTY_NOTE: Record<TraceEvent['certainty'], string> = {
  recorded: 'Read from a row that says so',
  derived: 'Worked out from other rows, not read from one',
  not_recorded: 'Looked for and not found, or could not be read: unknown',
};

export const ACTOR_LABEL: Record<TraceEvent['actor'], string> = {
  participant: 'Participant',
  model: 'Model',
  code: 'Code',
  vendor: 'Vendor',
  staff: 'Staff',
};

/** Where a line can be checked, as a reviewer would type it into a query. */
export function sourceLabel(source: TraceEvent['source']): string {
  if (source.id === null)
    return `${source.table}: no row${source.lookedFor ? ` (looked for ${source.lookedFor})` : ''}`;
  return `${source.table} ${source.id}${source.field ? `, ${source.field}` : ''}`;
}

function valueText(value: unknown): string {
  if (value === null || value === undefined) return 'not recorded';
  if (typeof value === 'string') return value === '' ? '(empty)' : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number')) {
    return value.length === 0 ? '(none)' : value.join(', ');
  }
  return JSON.stringify(value, null, 2);
}

const spaced = (key: string): string =>
  key
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();

/** An event's structured record as label and value pairs; nested values as indented JSON. */
export function detailEntries(detail: Record<string, unknown>): { label: string; value: string; block: boolean }[] {
  return Object.entries(detail)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      const text = valueText(value);
      return { label: spaced(key), value: text, block: text.includes('\n') || text.length > 90 };
    });
}

// ---- tone ---------------------------------------------------------------------

export type TraceTone = 'unknown' | 'high' | 'medium' | 'refused' | 'plain';

/**
 * The one colour a line carries. Unknown wins over everything: a turn with no
 * usable score is violet, never the green or gray of "none".
 */
export function traceTone(event: TraceEvent): TraceTone {
  if (event.unknown || event.certainty === 'not_recorded') return 'unknown';
  if (event.severity === 'high') return 'high';
  if (event.severity === 'medium') return 'medium';
  if (event.decision && (event.decision.state === 'refused' || event.decision.state === 'anomaly')) return 'refused';
  return 'plain';
}

// ---- reading a response -------------------------------------------------------

/** The session a line belongs to, for the time since its start. */
export function sessionStartTimes(trace: SessionTrace): Map<string, string | null> {
  return new Map(trace.header.sessions.map((s) => [s.sessionId, s.startedAt]));
}

/** True when the event a link points at is not in the window that was loaded. */
export function linkOutsideWindow(link: TraceCausalLink, events: TraceEvent[]): boolean {
  return link.eventId !== null && !events.some((e) => e.id === link.eventId);
}

/** "Events 1,501 to 3,000 of 4,210". */
export function windowLabel(window: SessionTrace['window'], shown: number): string {
  if (window.total === 0) return 'No events';
  const from = window.offset + 1;
  const to = window.offset + shown;
  return `Events ${from.toLocaleString('en-US')} to ${to.toLocaleString('en-US')} of ${window.total.toLocaleString('en-US')}`;
}
