import { describe, it, expect } from 'vitest';
import {
  ALL_LANES,
  DEFAULT_TRACE_FILTER,
  detailEntries,
  filterTraceEvents,
  formatTraceTime,
  isFiltered,
  linkOutsideWindow,
  nextTraceIndex,
  nextUnknownIndex,
  sinceSessionStart,
  soloLane,
  sourceLabel,
  toggleLane,
  traceEventFromHash,
  traceEventLink,
  traceTone,
  traceUrl,
  windowLabel,
} from './sessionTrace';
import { sessionFromHash } from './deepLink';
import type { TraceEvent, TraceLane } from '../../../shared/sessionTrace';

let seq = 0;
function event(over: Partial<TraceEvent> & { id: string }): TraceEvent {
  return {
    seq: seq++,
    sessionId: 's1',
    at: '2026-12-22T08:00:00.000Z',
    clock: 'server',
    kind: 'system_note',
    lane: 'session',
    actor: 'code',
    summary: over.id,
    detail: {},
    source: { table: 't', id: '1' },
    certainty: 'recorded',
    unknown: false,
    salient: false,
    ...over,
  };
}

const story = (): TraceEvent[] => {
  seq = 0;
  return [
    event({ id: 'start-1', kind: 'session_started', lane: 'session' }),
    event({ id: 'turn', kind: 'participant_turn', lane: 'turns' }),
    event({ id: 'score', kind: 'risk_score', lane: 'scores', severity: 'high', salient: true }),
    event({ id: 'gap', kind: 'risk_score_missing', lane: 'scores', certainty: 'not_recorded', unknown: true }),
    event({ id: 'page', kind: 'page', lane: 'pages', salient: true }),
    event({ id: 'start-2', kind: 'session_started', lane: 'session', sessionId: 's2' }),
    event({ id: 'tool', kind: 'tool_call', lane: 'tools', sessionId: 's2' }),
    event({ id: 'end', kind: 'session_ended', lane: 'session', sessionId: 's2', salient: true }),
  ];
};
const ids = (events: TraceEvent[]): string[] => events.map((e) => e.id);
const lanes = (...l: TraceLane[]): ReadonlySet<TraceLane> => new Set(l);

describe('deep link to an event', () => {
  it('reads the event from a session link, and the session id still reads', () => {
    const hash = '#session=live_abc-1&event=intervention_actions%3A4412%3Aretry%3A1';
    expect(traceEventFromHash(hash)).toBe('intervention_actions:4412:retry:1');
    expect(sessionFromHash(hash)).toBe('live_abc-1');
    expect(traceEventFromHash('#session=live_abc-1&event=messages:9')).toBe('messages:9');
  });

  it('a link built for an event reads back to the same session and event', () => {
    const link = traceEventLink('https://example.test', 'chat_17_x', 'risk_score_history:missing:88');
    expect(link).toBe('https://example.test/admin#session=chat_17_x&event=risk_score_history%3Amissing%3A88');
    const hash = link.slice(link.indexOf('#'));
    expect(sessionFromHash(hash)).toBe('chat_17_x');
    expect(traceEventFromHash(hash)).toBe('risk_score_history:missing:88');
  });

  it('refuses anything that is not an event id', () => {
    expect(traceEventFromHash('#session=abc')).toBeNull();
    expect(traceEventFromHash('#session=abc&event=')).toBeNull();
    expect(traceEventFromHash('#session=abc&event=%3Cscript%3E')).toBeNull();
    expect(traceEventFromHash('#session=abc&event=%E0%A4%A')).toBeNull();
    expect(traceEventFromHash(`#session=abc&event=${'a'.repeat(201)}`)).toBeNull();
  });

  it('asks the server for the page that holds the event', () => {
    expect(traceUrl('live 1')).toBe('/admin/api/sessions/live%201/trace');
    expect(traceUrl('s', { around: 'messages:9' })).toBe('/admin/api/sessions/s/trace?around=messages%3A9');
    expect(traceUrl('s', { offset: 1500 })).toBe('/admin/api/sessions/s/trace?offset=1500');
    expect(traceUrl('s', { offset: 0, around: null })).toBe('/admin/api/sessions/s/trace');
  });
});

describe('filters', () => {
  it('with no filter every line is shown, in order', () => {
    expect(ids(filterTraceEvents(story(), DEFAULT_TRACE_FILTER))).toEqual(ids(story()));
    expect(isFiltered(DEFAULT_TRACE_FILTER)).toBe(false);
  });

  it('a lane filter keeps its lines and the boundaries of the sessions they are in', () => {
    const kept = filterTraceEvents(story(), { ...DEFAULT_TRACE_FILTER, lanes: lanes('scores', 'pages') });
    expect(ids(kept)).toEqual(['start-1', 'score', 'gap', 'page']);
    const tools = filterTraceEvents(story(), { ...DEFAULT_TRACE_FILTER, lanes: lanes('tools') });
    expect(ids(tools)).toEqual(['start-2', 'tool']);
  });

  it('unknown-only keeps what is unknown or not recorded', () => {
    const kept = filterTraceEvents(story(), { ...DEFAULT_TRACE_FILTER, unknownOnly: true });
    expect(ids(kept)).toEqual(['start-1', 'gap']);
  });

  it('the short view is a filter over the same events: flagged turn, page, ending', () => {
    const kept = filterTraceEvents(story(), { ...DEFAULT_TRACE_FILTER, keyOnly: true });
    expect(ids(kept)).toEqual(['start-1', 'score', 'page', 'start-2', 'end']);
  });

  it('the line a link points at is kept whatever the filter', () => {
    const kept = filterTraceEvents(story(), { ...DEFAULT_TRACE_FILTER, lanes: lanes('pages') }, 'tool');
    expect(ids(kept)).toEqual(['start-1', 'page', 'start-2', 'tool']);
  });

  it('turning the last lane off shows every lane; solo twice does the same', () => {
    expect(toggleLane(lanes('tools'), 'tools')).toBe(ALL_LANES);
    expect([...toggleLane(lanes('tools'), 'pages')].sort()).toEqual(['pages', 'tools']);
    expect([...soloLane(ALL_LANES, 'pages')]).toEqual(['pages']);
    expect(soloLane(lanes('pages'), 'pages')).toBe(ALL_LANES);
    expect(isFiltered({ ...DEFAULT_TRACE_FILTER, lanes: lanes('pages') })).toBe(true);
  });
});

describe('keyboard', () => {
  it('arrows and j/k step, and stop at the ends', () => {
    expect(nextTraceIndex(0, 'ArrowDown', 5)).toBe(1);
    expect(nextTraceIndex(1, 'j', 5)).toBe(2);
    expect(nextTraceIndex(4, 'ArrowDown', 5)).toBe(4);
    expect(nextTraceIndex(0, 'ArrowUp', 5)).toBe(0);
    expect(nextTraceIndex(3, 'k', 5)).toBe(2);
  });

  it('Home, End and the page keys jump', () => {
    expect(nextTraceIndex(3, 'Home', 40)).toBe(0);
    expect(nextTraceIndex(3, 'End', 40)).toBe(39);
    expect(nextTraceIndex(3, 'PageDown', 40)).toBe(13);
    expect(nextTraceIndex(35, 'PageDown', 40)).toBe(39);
    expect(nextTraceIndex(3, 'PageUp', 40)).toBe(0);
  });

  it('any other key, or an empty list, moves nothing', () => {
    expect(nextTraceIndex(3, 'a', 40)).toBeNull();
    expect(nextTraceIndex(3, 'Enter', 40)).toBeNull();
    expect(nextTraceIndex(0, 'ArrowDown', 0)).toBeNull();
  });

  it('jumps to the next unknown line, wrapping, in either direction', () => {
    const events = story();
    expect(nextUnknownIndex(events, 0)).toBe(3);
    expect(nextUnknownIndex(events, 3)).toBe(3);
    expect(nextUnknownIndex(events, 6, -1)).toBe(3);
    expect(
      nextUnknownIndex(
        events.filter((e) => !e.unknown),
        0,
      ),
    ).toBeNull();
    expect(nextUnknownIndex([], 0)).toBeNull();
  });
});

describe('words', () => {
  it('a line with no time says so, never a made-up one', () => {
    expect(formatTraceTime(null)).toBe('no time');
    expect(formatTraceTime('not a date')).toBe('no time');
    expect(formatTraceTime('2026-12-22T08:00:05.000Z')).toMatch(/^\d{2}:\d{2}:05$/);
  });

  it('time since the session started', () => {
    const start = '2026-12-22T08:00:00.000Z';
    expect(sinceSessionStart('2026-12-22T08:00:47.400Z', start)).toBe('+0:47');
    expect(sinceSessionStart('2026-12-22T09:02:03.000Z', start)).toBe('+1:02:03');
    expect(sinceSessionStart('2026-12-22T07:59:58.000Z', start)).toBe('-0:02');
    expect(sinceSessionStart(null, start)).toBe('');
    expect(sinceSessionStart(start, null)).toBe('');
  });

  it('a source reads as the table and row to look at, or what was looked for', () => {
    expect(sourceLabel({ table: 'risk_score_history', id: '881' })).toBe('risk_score_history 881');
    expect(sourceLabel({ table: 'intervention_actions', id: '7', field: 'action_details.paging.retry.log[0]' })).toBe(
      'intervention_actions 7, action_details.paging.retry.log[0]',
    );
    expect(sourceLabel({ table: 'risk_score_history', id: null, lookedFor: 'message_id = 55' })).toBe(
      'risk_score_history: no row (looked for message_id = 55)',
    );
  });

  it('a record is written as labels and values, with what is absent said', () => {
    expect(
      detailEntries({
        llmScore: 80,
        keywords: [],
        llm_context: null,
        delivered: false,
        channels: [{ channel: 'sms', ok: true }],
        skip: undefined,
      }),
    ).toEqual([
      { label: 'llm score', value: '80', block: false },
      { label: 'keywords', value: '(none)', block: false },
      { label: 'llm context', value: 'not recorded', block: false },
      { label: 'delivered', value: 'false', block: false },
      { label: 'channels', value: '[\n  {\n    "channel": "sms",\n    "ok": true\n  }\n]', block: true },
    ]);
  });

  it('the window of a long story is said in numbers', () => {
    expect(windowLabel({ total: 4210, offset: 1500, limit: 1500, partial: true }, 1500)).toBe(
      'Events 1,501 to 3,000 of 4,210',
    );
    expect(windowLabel({ total: 0, offset: 0, limit: 1500, partial: false }, 0)).toBe('No events');
  });
});

describe('tone', () => {
  it('unknown wins over any severity: a degraded high floor is violet, not red', () => {
    expect(traceTone(event({ id: 'a', unknown: true, severity: 'high' }))).toBe('unknown');
    expect(traceTone(event({ id: 'b', certainty: 'not_recorded' }))).toBe('unknown');
  });

  it('high and medium carry their colour, a refusal or anomaly its own, the rest none', () => {
    expect(traceTone(event({ id: 'a', severity: 'high' }))).toBe('high');
    expect(traceTone(event({ id: 'b', severity: 'medium' }))).toBe('medium');
    const refused = { state: 'refused', reason: 'schema', basis: 'derived', source: null } as const;
    expect(traceTone(event({ id: 'c', decision: refused }))).toBe('refused');
    expect(traceTone(event({ id: 'd', decision: { ...refused, state: 'anomaly' } }))).toBe('refused');
    expect(traceTone(event({ id: 'e', decision: { ...refused, state: 'not_recorded' } }))).toBe('plain');
    expect(traceTone(event({ id: 'f', severity: 'low' }))).toBe('plain');
  });
});

describe('a link of the causal chain outside the loaded window', () => {
  it('is known, so the page can fetch the window that holds it', () => {
    const events = story();
    const link = { label: 'x', certainty: 'recorded', missing: false } as const;
    expect(linkOutsideWindow({ ...link, eventId: 'page' }, events)).toBe(false);
    expect(linkOutsideWindow({ ...link, eventId: 'messages:1' }, events)).toBe(true);
    expect(linkOutsideWindow({ ...link, eventId: null, missing: true }, events)).toBe(false);
  });
});
