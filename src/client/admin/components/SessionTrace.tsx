// Session Detail: the session trace (harness PRD S1). ONE timeline for this
// session and the sessions that are the same story (a voice call, the typed
// chat it was handed to, a recovery call), under a header that answers "why
// did this session end this way?". Backed by GET
// /admin/api/sessions/:sessionId/trace, which serves content exactly as the
// transcript does for this viewer.
//
// Every line names the row it was read from. What is unknown or not recorded
// is violet with an icon and words (the S2 "Unknown" treatment), never the
// green or gray of "nothing happened".
//
// Keys, with the focus in the list: Up/Down or j/k move, Home/End jump,
// Enter or Space opens a line, u goes to the next unknown line.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  CornerDownRight,
  Flag,
  HelpCircle,
  List,
  MessageSquare,
  Navigation,
  Play,
  Settings,
  Shield,
  Shuffle,
  Tool,
  XCircle,
  type Icon,
} from 'react-feather';
import { getJson } from '../../shared/http';
import { severityBadgeClass } from '../../shared/severity';
import { INTEGRITY_FLAG_LABEL, type IntegrityFlag } from '../../../shared/sessionIntegrity';
import {
  shortSessionId,
  TOOL_DECISION_LABEL,
  TRACE_LANE_DESCRIPTION,
  TRACE_LANE_LABEL,
  TRACE_LANES,
  type SessionTrace as SessionTraceData,
  type TraceCausalLink,
  type TraceConfigSummary,
  type TraceEvent,
  type TraceLane,
} from '../../../shared/sessionTrace';
import {
  ACTOR_LABEL,
  CERTAINTY_LABEL,
  CERTAINTY_NOTE,
  CLOCK_NOTE,
  DEFAULT_TRACE_FILTER,
  detailEntries,
  filterTraceEvents,
  formatTraceTime,
  isFiltered,
  nextTraceIndex,
  nextUnknownIndex,
  sessionStartTimes,
  sinceSessionStart,
  soloLane,
  sourceLabel,
  toggleLane,
  traceEventLink,
  traceTone,
  traceUrl,
  windowLabel,
  type TraceFilter,
  type TraceTone,
} from '../utils/sessionTrace';
import { UNKNOWN_BADGE_CLASS } from './IntegrityBadges';

const LANE_ICON: Record<TraceLane, Icon> = {
  turns: MessageSquare,
  scores: Activity,
  flags: Flag,
  steers: Navigation,
  tools: Tool,
  pages: Bell,
  handoffs: Shuffle,
  session: Play,
  config: Settings,
  integrity: Shield,
};

const TONE_ROW: Record<TraceTone, string> = {
  unknown: 'border-l-4 border-violet-400 bg-violet-50',
  high: 'border-l-4 border-red-500 bg-red-50',
  medium: 'border-l-4 border-amber-400 bg-amber-50',
  refused: 'border-l-4 border-gray-700 bg-gray-100',
  plain: 'border-l-4 border-transparent',
};

const CHIP = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium';
const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600';

interface SessionTraceProps {
  sessionId: string;
  /** An event to open on (a deep link: #session=<id>&event=<event id>). */
  initialEventId?: string | null;
}

function UnknownChip({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span className={`${CHIP} ${UNKNOWN_BADGE_CLASS}`} title={title}>
      <HelpCircle size={12} aria-hidden="true" />
      {children}
    </span>
  );
}

function CopyLink({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch((err) => console.error('Failed to copy:', err));
      }}
      className={`inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 ${FOCUS}`}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      {copied ? 'Copied' : label}
    </button>
  );
}

function ConfigBlock({ config, onJump }: { config: TraceConfigSummary; onJump: (eventId: string) => void }) {
  if (config.state !== 'recorded') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-gray-600">{shortSessionId(config.sessionId)}</span>
        <UnknownChip>
          {config.state === 'failed' ? 'Version record failed' : 'Version record missing'}
          {config.reason ? ` (${config.reason.replace(/_/g, ' ')})` : ''}
        </UnknownChip>
        <span className="text-xs text-gray-600">
          The models, prompts and switches this session ran under are not known.
        </span>
      </div>
    );
  }
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="font-mono text-xs text-gray-600">{shortSessionId(config.sessionId)}</span>
        <span>{[config.channel, config.variant].filter(Boolean).join(', ') || 'channel not recorded'}</span>
        {config.models.map((m) => (
          <span key={m.label}>
            <span className="text-gray-500">{m.label}:</span> <span className="font-mono text-xs">{m.value}</span>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span>
          <span className="text-gray-500">Prompt:</span> {config.promptLabel ?? 'label not recorded'}
          {config.promptHash && (
            <span className="font-mono text-xs text-gray-600" title={config.promptHash}>
              {' '}
              {config.promptHash.slice(0, 10)}
            </span>
          )}
        </span>
        <span>
          <span className="text-gray-500">Commit:</span>{' '}
          <span className="font-mono text-xs">{config.appCommit ? config.appCommit.slice(0, 10) : 'not recorded'}</span>
        </span>
        {config.eventId && (
          <button
            type="button"
            onClick={() => onJump(config.eventId as string)}
            className={`text-xs text-blue-700 underline hover:text-blue-900 ${FOCUS}`}
          >
            full record
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1 mt-0.5">
        <span className="text-gray-500">
          Switches on ({config.switchesOn.length} of {config.switchCount}):
        </span>
        {config.switchesOn.length === 0 && <span>none</span>}
        {config.switchesOn.map((s) => (
          <span key={s.id} className={`${CHIP} bg-gray-100 text-gray-800 font-mono`} title={s.value}>
            {s.id}
            {s.value !== 'true' && s.value.length <= 24 ? `=${s.value}` : ''}
          </span>
        ))}
        {config.switchesUnknown.map((id) => (
          <UnknownChip key={id} title="Could not be read when the session started: unknown, not off">
            <span className="font-mono">{id}</span>
          </UnknownChip>
        ))}
      </div>
    </div>
  );
}

function EventDetail({ event, link }: { event: TraceEvent; link: string }) {
  const entries = detailEntries(event.detail);
  return (
    <div className="ml-[8.5rem] mr-2 mb-2 rounded border border-gray-200 bg-white p-2 text-xs text-gray-800">
      {event.text != null && event.text !== '' && event.contentState !== 'unavailable' && (
        <p className="mb-2 whitespace-pre-wrap text-sm text-gray-900">
          {event.text}
          {event.contentState === 'redacted' && <span className="ml-2 text-xs text-gray-500">(redacted copy)</span>}
        </p>
      )}
      {event.decision && (
        <p className="mb-2">
          <span className="font-semibold">{TOOL_DECISION_LABEL[event.decision.state]}</span>
          {event.decision.reason ? `: ${event.decision.reason.replace(/_/g, ' ')}` : ''}
          {event.decision.state === 'not_recorded'
            ? '. Nothing records whether code allowed this call; that is not the same as allowed.'
            : event.decision.basis === 'derived'
              ? ' (derived from the wording of the answer code gave the model)'
              : ''}
          {event.decision.source && (
            <span className="ml-1 font-mono text-gray-600">[{sourceLabel(event.decision.source)}]</span>
          )}
        </p>
      )}
      {entries.length > 0 && (
        <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-0.5">
          {entries.map((entry) => (
            <div key={entry.label} className="contents">
              <dt className="text-gray-500">{entry.label}</dt>
              <dd className={entry.block ? 'whitespace-pre-wrap break-words font-mono' : 'break-words'}>
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-gray-100 pt-2 text-gray-600">
        <span title="Where this line can be checked">
          Source: <span className="font-mono">{sourceLabel(event.source)}</span>
        </span>
        <span title={CERTAINTY_NOTE[event.certainty]}>{CERTAINTY_LABEL[event.certainty]}</span>
        <span>{CLOCK_NOTE[event.clock]}</span>
        {event.at && <span>{new Date(event.at).toLocaleString()}</span>}
        <CopyLink text={link} label="Copy link to this line" />
      </div>
    </div>
  );
}

export default function SessionTrace({ sessionId, initialEventId = null }: SessionTraceProps) {
  const [trace, setTrace] = useState<SessionTraceData | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<TraceFilter>(DEFAULT_TRACE_FILTER);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  /** The line a link points at: kept through any filter, opened and focused once it is on the page. */
  const [target, setTarget] = useState<string | null>(initialEventId);
  const [targetMissing, setTargetMissing] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | null>(initialEventId);

  const load = useCallback(
    (window: { offset?: number; around?: string | null }) => {
      let live = true;
      setLoading(true);
      setFailed(false);
      getJson<SessionTraceData>(traceUrl(sessionId, window))
        .then((data) => {
          if (!live) return;
          setTrace(data);
          if (window.around) setTargetMissing(!data.events.some((e) => e.id === window.around));
        })
        .catch((err) => {
          console.error('Failed to fetch the session trace:', err);
          if (live) setFailed(true);
        })
        .finally(() => live && setLoading(false));
      return () => {
        live = false;
      };
    },
    [sessionId],
  );

  useEffect(() => {
    setTrace(null);
    setExpanded(new Set());
    setFilter(DEFAULT_TRACE_FILTER);
    setTarget(initialEventId);
    setTargetMissing(false);
    pendingFocus.current = initialEventId;
    return load({ around: initialEventId });
  }, [sessionId, initialEventId, load]);

  const visible = useMemo(
    () => (trace ? filterTraceEvents(trace.events, filter, target) : []),
    [trace, filter, target],
  );
  const starts = useMemo(() => (trace ? sessionStartTimes(trace) : new Map<string, string | null>()), [trace]);

  // A line asked for by a link: open it and move the focus to it once it is on the page.
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id || !visible.some((e) => e.id === id)) return;
    pendingFocus.current = null;
    setActiveId(id);
    setExpanded((prev) => new Set(prev).add(id));
    const el = rows.current.get(id);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.focus({ preventScroll: true });
    }
  }, [visible]);

  const jumpTo = useCallback(
    (eventId: string) => {
      if (!trace) return;
      setTarget(eventId);
      setTargetMissing(false);
      pendingFocus.current = eventId;
      if (!trace.events.some((e) => e.id === eventId)) {
        load({ around: eventId });
        return;
      }
      // Already loaded: the effect above runs when `visible` changes; when it
      // does not (the line was already visible), do it here.
      const el = rows.current.get(eventId);
      if (el) {
        pendingFocus.current = null;
        setActiveId(eventId);
        setExpanded((prev) => new Set(prev).add(eventId));
        el.scrollIntoView({ block: 'center' });
        el.focus({ preventScroll: true });
      }
    },
    [trace, load],
  );

  const toggle = (id: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const focusIndex = (index: number): void => {
    const event = visible[index];
    if (!event) return;
    setActiveId(event.id);
    const el = rows.current.get(event.id);
    if (el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    }
  };

  const onRowKey = (e: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'u' || e.key === 'U') {
      const next = nextUnknownIndex(visible, index, e.shiftKey ? -1 : 1);
      if (next !== null) {
        e.preventDefault();
        focusIndex(next);
      }
      return;
    }
    const next = nextTraceIndex(index, e.key, visible.length);
    if (next === null) return;
    e.preventDefault();
    focusIndex(next);
  };

  if (failed && !trace) {
    return (
      <div className="rounded-lg border border-violet-300 bg-violet-50 p-3 text-sm text-violet-900" role="alert">
        <HelpCircle size={14} className="mr-1 inline" aria-hidden="true" />
        The session trace could not be loaded. Nothing is known either way from this page; the Record tab still shows
        the individual panels.
        <button type="button" onClick={() => load({ around: target })} className={`ml-2 underline ${FOCUS}`}>
          Try again
        </button>
      </div>
    );
  }
  if (!trace) return <p className="py-8 text-center text-gray-500">Loading the session trace...</p>;

  const { header, why } = trace;
  const ending = header.ending;
  const peak = header.peakRisk;
  const origin = window.location.origin;
  const activeIndex = Math.max(
    0,
    visible.findIndex((e) => e.id === activeId),
  );
  const multi = header.sessions.length > 1;

  const whyLink = (link: TraceCausalLink, index: number) => {
    const tone = link.missing || link.certainty === 'not_recorded' ? 'unknown' : link.certainty;
    const body = (
      <>
        {tone === 'unknown' && <HelpCircle size={12} className="flex-shrink-0" aria-hidden="true" />}
        <span>{link.label}</span>
        {link.missing && <span className="font-semibold"> (not recorded)</span>}
        {tone === 'derived' && <span className="text-gray-500"> (derived)</span>}
      </>
    );
    return (
      <li key={`${index}:${link.eventId ?? link.label}`} className="flex items-start gap-1">
        <span className="mt-0.5 w-5 flex-shrink-0 text-right text-xs text-gray-500">{index + 1}.</span>
        {link.eventId ? (
          <button
            type="button"
            onClick={() => jumpTo(link.eventId as string)}
            className={`inline-flex items-start gap-1 rounded px-1 text-left underline decoration-dotted hover:bg-blue-50 ${FOCUS} ${
              tone === 'unknown' ? 'text-violet-900' : 'text-gray-900'
            }`}
          >
            {body}
          </button>
        ) : (
          <span className={`inline-flex items-start gap-1 rounded px-1 ${UNKNOWN_BADGE_CLASS}`}>{body}</span>
        )}
      </li>
    );
  };

  return (
    <div className="text-sm" data-testid="session-trace">
      {/* How it ended */}
      <section aria-label="How the session ended" className="mb-3 rounded-lg border border-gray-200 bg-white p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 font-semibold text-navy">
              <List size={16} aria-hidden="true" />
              {ending ? ending.label : 'Ending not available'}
              {ending && !ending.ended && <span className={`${CHIP} bg-blue-100 text-blue-800`}>live</span>}
              {ending && ending.ended && !ending.recorded && <UnknownChip>Reason not recorded</UnknownChip>}
            </h3>
            {ending && ending.ended && (
              <p className="mt-0.5 text-gray-700">
                Participant was shown:{' '}
                {ending.screen ? (
                  ending.screenLabel
                ) : (
                  <UnknownChip title="The browser never reported which end screen it showed">not reported</UnknownChip>
                )}
                {ending.endedOnGenericMessage === 'yes' && (
                  <span className={`${CHIP} ml-2 bg-amber-100 text-amber-800`}>
                    <AlertTriangle size={12} aria-hidden="true" />
                    ended on a generic message
                  </span>
                )}
                {ending.endedOnGenericMessage === 'unknown' && ending.screen && (
                  <span className="ml-2 text-xs text-gray-500">(whether the wording was generic is not known)</span>
                )}
                {ending.endedBy && <span className="ml-2 text-xs text-gray-500">ended_by: {ending.endedBy}</span>}
              </p>
            )}
          </div>
          <div className="text-right text-xs text-gray-500">
            {trace.window.total.toLocaleString('en-US')} events
            {trace.unknownCount > 0 && (
              <>
                , <span className="font-semibold text-violet-800">{trace.unknownCount} unknown</span>
              </>
            )}
          </div>
        </div>

        <dl className="mt-2 grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-1.5">
          <dt className="text-gray-500">Peak risk</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {peak.score === null ? (
              <UnknownChip>No turn has a usable score</UnknownChip>
            ) : (
              <>
                <span className={`${CHIP} ${severityBadgeClass(peak.severity === 'none' ? null : peak.severity)}`}>
                  {peak.score} ({peak.severity})
                </span>
                {peak.eventId && (
                  <button
                    type="button"
                    onClick={() => jumpTo(peak.eventId as string)}
                    className={`text-blue-700 underline hover:text-blue-900 ${FOCUS}`}
                  >
                    turn {peak.turn ?? '?'}
                    {multi && peak.sessionId ? ` of ${shortSessionId(peak.sessionId)}` : ''}
                  </button>
                )}
                {peak.how && <span className="text-gray-600">by {peak.how}</span>}
              </>
            )}
            {peak.unknownTurns > 0 && (
              <UnknownChip title="The peak is the peak of the scored turns only">
                {peak.unknownTurns} of {peak.unknownTurns + peak.scoredTurns} turns unknown
              </UnknownChip>
            )}
          </dd>

          <dt className="text-gray-500">Paging</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <span
              className={
                header.paging.state === 'not_delivered'
                  ? 'font-semibold text-red-700'
                  : header.paging.state === 'delivered_late' || header.paging.state === 'retry_pending'
                    ? 'font-semibold text-amber-800'
                    : ''
              }
            >
              {header.paging.state === 'not_delivered' && (
                <XCircle size={14} className="mr-1 inline" aria-hidden="true" />
              )}
              {header.paging.state === 'delivery_not_recorded' ? (
                <UnknownChip>{header.paging.label}</UnknownChip>
              ) : (
                header.paging.label
              )}
            </span>
            {header.paging.pages.map((p, i) => (
              <button
                key={p.eventId}
                type="button"
                onClick={() => jumpTo(p.eventId)}
                className={`text-xs text-blue-700 underline hover:text-blue-900 ${FOCUS}`}
              >
                {header.paging.pages.length > 1 ? `decision ${i + 1}` : 'the row'}
              </button>
            ))}
          </dd>

          <dt className="text-gray-500">Integrity</dt>
          <dd className="flex flex-wrap items-center gap-1">
            {!header.integrity.recorded ? (
              <UnknownChip title="Migration 141 is not on this database, or the read failed">
                Not recorded: nothing is known either way
              </UnknownChip>
            ) : header.integrity.raised.length === 0 ? (
              <span className={`${CHIP} bg-gray-100 text-gray-700`}>
                <Check size={12} aria-hidden="true" />
                No integrity flags
              </span>
            ) : (
              header.integrity.raised.map((flag) => (
                <UnknownChip key={flag}>{INTEGRITY_FLAG_LABEL[flag as IntegrityFlag] ?? flag}</UnknownChip>
              ))
            )}
          </dd>

          <dt className="text-gray-500">Configuration</dt>
          <dd>
            <button
              type="button"
              onClick={() => setShowConfig((v) => !v)}
              aria-expanded={showConfig}
              className={`inline-flex items-center gap-1 text-left ${FOCUS}`}
            >
              {showConfig ? (
                <ChevronDown size={14} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} aria-hidden="true" />
              )}
              {header.config.every((c) => c.state !== 'recorded') ? (
                <UnknownChip>
                  Version record missing{header.config.length > 1 ? ` for all ${header.config.length} sessions` : ''}
                </UnknownChip>
              ) : (
                header.config
                  .map((c) =>
                    c.state === 'recorded'
                      ? `${c.models.map((m) => m.value).join(', ') || 'models not recorded'}; prompt ${c.promptLabel ?? 'not recorded'}; commit ${c.appCommit ? c.appCommit.slice(0, 7) : 'not recorded'}; ${c.switchesOn.length} switches on`
                      : 'VERSION RECORD MISSING',
                  )
                  .join('  |  ')
              )}
            </button>
            {showConfig && (
              <div className="mt-1 space-y-2 rounded border border-gray-200 bg-gray-50 p-2">
                {header.config.map((c) => (
                  <ConfigBlock key={c.sessionId} config={c} onJump={jumpTo} />
                ))}
              </div>
            )}
          </dd>

          {multi && (
            <>
              <dt className="text-gray-500">Sessions</dt>
              <dd className="flex flex-wrap items-center gap-x-1 gap-y-1">
                {header.sessions.map((s, i) => (
                  <span key={s.sessionId} className="inline-flex items-center gap-1">
                    {i > 0 && (
                      <span className="inline-flex items-center gap-1 text-xs text-gray-500">
                        <CornerDownRight size={12} aria-hidden="true" />
                        {s.link.basis === 'link_row' ? 'linked by the app' : 'recovery stamp (derived)'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => jumpTo(`therapy_sessions:${s.sessionId}:start`)}
                      title={s.sessionId}
                      className={`${CHIP} border ${
                        s.sessionId === header.requestedSessionId
                          ? 'border-navy bg-blue-50 text-navy'
                          : 'border-gray-300 bg-white text-gray-800'
                      } hover:bg-blue-100 ${FOCUS}`}
                    >
                      {s.type === 'realtime' ? 'Voice' : s.type === 'chat' ? 'Typed chat' : (s.type ?? 'Session')}{' '}
                      <span className="font-mono">{shortSessionId(s.sessionId)}</span>
                      {s.sessionId === header.requestedSessionId ? ' (this one)' : ''}
                      {s.contentView === 'redacted' ? ', redacted' : ''}
                    </button>
                  </span>
                ))}
              </dd>
            </>
          )}
        </dl>
      </section>

      {/* Why it ended this way */}
      <section aria-label="Why it ended this way" className="mb-3 rounded-lg border border-gray-200 bg-white p-3">
        <h3 className="flex flex-wrap items-center gap-2 font-semibold text-navy">
          Why it ended this way
          {why.established ? (
            <span className={`${CHIP} bg-gray-100 text-gray-700`}>
              <Check size={12} aria-hidden="true" />
              every link is in the record
            </span>
          ) : (
            <UnknownChip>
              Not fully established: {why.missing.length} {why.missing.length === 1 ? 'gap' : 'gaps'}
            </UnknownChip>
          )}
        </h3>
        <ol className="mt-1 space-y-0.5">{why.links.map(whyLink)}</ol>
        {why.missing.length > 0 && (
          <div className="mt-2 rounded border border-violet-300 bg-violet-50 p-2 text-violet-900">
            <p className="text-xs font-semibold">What the record cannot say:</p>
            <ul className="ml-4 list-disc text-xs">
              {why.missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Filters */}
      <div className="mb-2 flex flex-wrap items-center gap-1" role="group" aria-label="Show lanes">
        {TRACE_LANES.map((lane) => {
          const LaneIcon = LANE_ICON[lane];
          const on = filter.lanes.has(lane);
          const count = trace.laneCounts[lane] ?? 0;
          return (
            <button
              key={lane}
              type="button"
              aria-pressed={on}
              title={`${TRACE_LANE_DESCRIPTION[lane]}. Click to show or hide; double-click to show only this lane.`}
              onClick={() => setFilter((f) => ({ ...f, lanes: toggleLane(f.lanes, lane) }))}
              onDoubleClick={() => setFilter((f) => ({ ...f, lanes: soloLane(new Set<TraceLane>(), lane) }))}
              className={`${CHIP} border ${FOCUS} ${
                on ? 'border-navy bg-navy text-white' : 'border-gray-300 bg-white text-gray-500 line-through'
              } ${count === 0 ? 'opacity-60' : ''}`}
            >
              <LaneIcon size={12} aria-hidden="true" />
              {TRACE_LANE_LABEL[lane]} {count}
            </button>
          );
        })}
        <span className="mx-1 h-4 w-px bg-gray-300" aria-hidden="true" />
        <button
          type="button"
          aria-pressed={filter.keyOnly}
          title="The short view: the flagged turn, what was shown, who was paged, why it ended"
          onClick={() => setFilter((f) => ({ ...f, keyOnly: !f.keyOnly }))}
          className={`${CHIP} border ${FOCUS} ${filter.keyOnly ? 'border-navy bg-navy text-white' : 'border-gray-300 bg-white text-gray-700'}`}
        >
          Key events only
        </button>
        <button
          type="button"
          aria-pressed={filter.unknownOnly}
          onClick={() => setFilter((f) => ({ ...f, unknownOnly: !f.unknownOnly }))}
          className={`${CHIP} border ${FOCUS} ${
            filter.unknownOnly ? 'border-violet-700 bg-violet-700 text-white' : `${UNKNOWN_BADGE_CLASS}`
          }`}
        >
          <HelpCircle size={12} aria-hidden="true" />
          Unknown only ({trace.unknownCount})
        </button>
        {isFiltered(filter) && (
          <button
            type="button"
            onClick={() => setFilter(DEFAULT_TRACE_FILTER)}
            className={`text-xs text-blue-700 underline ${FOCUS}`}
          >
            show everything
          </button>
        )}
        <span className="ml-auto text-xs text-gray-500" aria-live="polite">
          {loading ? 'Loading...' : `${visible.length} of ${trace.events.length} lines shown`}
        </span>
      </div>

      {targetMissing && target && (
        <p className={`mb-2 rounded px-2 py-1 text-xs ${UNKNOWN_BADGE_CLASS}`} role="status">
          <HelpCircle size={12} className="mr-1 inline" aria-hidden="true" />
          The linked line (<span className="font-mono">{target}</span>) is not in this trace. The row may have been
          removed, or the link is for another session.
        </p>
      )}

      {trace.window.partial && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
          <Clock size={12} aria-hidden="true" />
          <span>
            A long story: {windowLabel(trace.window, trace.events.length)}. The header and the chain above cover all of
            it.
          </span>
          <button
            type="button"
            disabled={trace.window.offset === 0 || loading}
            onClick={() => load({ offset: Math.max(0, trace.window.offset - trace.window.limit) })}
            className={`rounded border border-amber-400 bg-white px-2 py-0.5 disabled:opacity-50 ${FOCUS}`}
          >
            Earlier
          </button>
          <button
            type="button"
            disabled={trace.window.offset + trace.events.length >= trace.window.total || loading}
            onClick={() => load({ offset: trace.window.offset + trace.window.limit })}
            className={`rounded border border-amber-400 bg-white px-2 py-0.5 disabled:opacity-50 ${FOCUS}`}
          >
            Later
          </button>
        </div>
      )}

      {/* The timeline */}
      <ol aria-label="Session timeline" className="rounded-lg border border-gray-200 bg-white">
        {visible.length === 0 && <li className="p-3 text-gray-500">No lines match these filters.</li>}
        {visible.map((event, index) => {
          const LaneIcon = LANE_ICON[event.lane];
          const tone = traceTone(event);
          const open = expanded.has(event.id);
          const boundary = event.kind === 'session_started';
          return (
            <li
              key={event.id}
              className={`${boundary && index > 0 ? 'border-t-2 border-navy' : 'border-t border-gray-100'} first:border-t-0`}
            >
              {boundary && multi && (
                <div className="bg-navy px-2 py-0.5 text-xs font-semibold text-white">
                  Session <span className="font-mono">{event.sessionId}</span>
                </div>
              )}
              <button
                type="button"
                ref={(el) => {
                  if (el) rows.current.set(event.id, el);
                  else rows.current.delete(event.id);
                }}
                tabIndex={index === activeIndex ? 0 : -1}
                aria-expanded={open}
                onClick={() => {
                  setActiveId(event.id);
                  toggle(event.id);
                }}
                onFocus={() => setActiveId(event.id)}
                onKeyDown={(e) => onRowKey(e, index)}
                className={`flex w-full items-start gap-2 px-2 py-1 text-left hover:bg-blue-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${TONE_ROW[tone]} ${
                  event.id === target ? 'ring-1 ring-inset ring-blue-400' : ''
                }`}
              >
                <span
                  className="w-[4.25rem] flex-shrink-0 font-mono text-xs leading-5 text-gray-600"
                  title={`${event.at ? new Date(event.at).toLocaleString() : 'No time recorded'}. ${CLOCK_NOTE[event.clock]}`}
                >
                  {formatTraceTime(event.at)}
                  {event.clock === 'browser' && <span title={CLOCK_NOTE.browser}>*</span>}
                  <span className="block text-[10px] leading-3 text-gray-400">
                    {sinceSessionStart(event.at, starts.get(event.sessionId) ?? null)}
                  </span>
                </span>
                <span className="flex w-[6.75rem] flex-shrink-0 items-center gap-1 text-xs leading-5 text-gray-600">
                  <LaneIcon size={12} className="flex-shrink-0" aria-hidden="true" />
                  <span className="truncate" title={`${TRACE_LANE_LABEL[event.lane]} lane`}>
                    {ACTOR_LABEL[event.actor]}
                  </span>
                </span>
                <span className="min-w-0 flex-1 leading-5 text-gray-900">
                  {tone === 'unknown' && (
                    <span className={`${CHIP} mr-1 ${UNKNOWN_BADGE_CLASS}`}>
                      <HelpCircle size={12} aria-hidden="true" />
                      {event.certainty === 'not_recorded' ? 'Not recorded' : 'Unknown'}
                    </span>
                  )}
                  {tone !== 'unknown' &&
                    event.severity &&
                    event.severity !== 'none' &&
                    event.severity !== 'unknown' && (
                      <span className={`${CHIP} mr-1 ${severityBadgeClass(event.severity)}`}>{event.severity}</span>
                    )}
                  {event.decision && event.decision.state !== 'not_recorded' && (
                    <span
                      className={`${CHIP} mr-1 ${event.decision.state === 'allowed' ? 'bg-gray-100 text-gray-800' : 'bg-gray-800 text-white'}`}
                    >
                      {TOOL_DECISION_LABEL[event.decision.state]}
                    </span>
                  )}
                  {event.decision && event.decision.state === 'not_recorded' && (
                    <span className={`${CHIP} mr-1 ${UNKNOWN_BADGE_CLASS}`}>
                      <HelpCircle size={12} aria-hidden="true" />
                      {TOOL_DECISION_LABEL.not_recorded}
                    </span>
                  )}
                  <span className={boundary || event.kind === 'session_ended' ? 'font-semibold' : ''}>
                    {event.summary}
                  </span>
                  {event.certainty === 'derived' && <span className="ml-1 text-xs text-gray-500">(derived)</span>}
                </span>
                {open ? (
                  <ChevronDown size={14} className="mt-0.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} className="mt-0.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
                )}
              </button>
              {open && <EventDetail event={event} link={traceEventLink(origin, header.requestedSessionId, event.id)} />}
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-xs text-gray-500">
        Keys: Up/Down or j/k move, Home/End jump, Enter opens a line, u goes to the next unknown line. Times marked *
        are the participant&apos;s browser clock. Order: {trace.ordering}
      </p>
    </div>
  );
}
