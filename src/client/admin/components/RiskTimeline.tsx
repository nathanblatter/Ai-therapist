// Per-session risk timeline inside SessionDetail: a sparkline of every
// per-message risk score plus the stage-2 LLM's context judgment and
// reasoning for each scored message, so a reviewer can see WHY a session
// was (or wasn't) flagged. Backed by /admin/api/sessions/:id/risk-history.
//
// Unknown is not safe (harness PRD S2): a turn the assessor could not score, a
// check that timed out and a turn with no score at all are shown as UNKNOWN,
// with the reason, in their own colour with an icon and a label. They are
// never drawn on the score line and never counted as a 0.
import { useState, useEffect, useCallback } from 'react';
import { getJson, HttpError } from '../../shared/http';
import { ChevronDown, ChevronRight, Activity, HelpCircle } from 'react-feather';
import { storedRiskTextClass } from '../../shared/severity';
import { RISK_BANDS } from '../../../shared/riskBands';
import {
  ASSESSMENT_STATUS_LABEL,
  describeIntegrityEvent,
  isUnknownAssessment,
  isUnscoredTurnEvent,
  type AssessmentStatus,
} from '../../../shared/sessionIntegrity';
import { UNKNOWN_BADGE_CLASS } from './IntegrityBadges';
import { RawDerivedWithheldNote } from './RedactionWithheld';
import type { RedactionWithheldMarker } from '../../../shared/researcherRedactionGate';
import type { IntegrityEvent, SessionIntegrity } from './SessionIntegrityPanel';

export interface RiskEntry {
  history_id: string;
  risk_score: number;
  severity: string | null;
  /** Set by the server for every row: the stored status, the pre-141
   *  degraded marker, or null when nothing was recorded. */
  assessment_status?: AssessmentStatus | null;
  score_factors?: {
    method?: string;
    keywords?: string[];
    llm_context?: string;
    llm_reasoning?: string;
    trajectory_trend?: string;
    llm_error?: string;
  } | null;
  calculated_at: string;
  /** Researcher redaction gate: the assessor's reasoning and matched phrases
   *  exist and were not sent. */
  redaction_withheld?: RedactionWithheldMarker | null;
}

/** One point of the timeline: a scored turn, or an unknown one. */
export type TimelinePoint =
  | { key: string; at: string; unknown: false; entry: RiskEntry }
  | {
      key: string;
      at: string;
      unknown: true;
      /** Why it is unknown, in words. */
      reason: string;
      /** A screen-only floor, when a screen signal stood in for the assessor. Never a 0. */
      floor: number | null;
      floorSeverity: string | null;
      entry: RiskEntry | null;
    };

/**
 * The session's turns in time order, each either scored or unknown. Risk rows
 * whose status says the score is not an assessment become unknown points (a
 * screen-only floor above 0 is kept as a floor; a 0 is dropped, because it is
 * not a score). Integrity events for turns that have no risk row at all (the
 * scorer or the pipeline failed, the row was lost, the vendor cut speech that
 * was never transcribed) are added as unknown points. Exported for tests.
 */
export function buildRiskTimeline(history: RiskEntry[], events: IntegrityEvent[] = []): TimelinePoint[] {
  const points: TimelinePoint[] = history.map((entry) => {
    const status = entry.assessment_status ?? null;
    if (!isUnknownAssessment(status)) {
      return { key: `h${entry.history_id}`, at: entry.calculated_at, unknown: false, entry };
    }
    const floor = status === 'degraded_fallback' && entry.risk_score > 0 ? entry.risk_score : null;
    return {
      key: `h${entry.history_id}`,
      at: entry.calculated_at,
      unknown: true,
      reason: ASSESSMENT_STATUS_LABEL[status as AssessmentStatus].replace(/^Unknown: /, ''),
      floor,
      floorSeverity: floor === null ? null : entry.severity,
      entry,
    };
  });
  for (const event of events) {
    if (!isUnscoredTurnEvent(event)) continue;
    points.push({
      key: `e${event.event_id}`,
      at: event.occurred_at,
      unknown: true,
      reason: describeIntegrityEvent(event),
      floor: null,
      floorSeverity: null,
      entry: null,
    });
  }
  return points.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

/** The colour of an unknown marker: not a risk-band colour, not the line. */
const UNKNOWN_FILL = '#6d28d9';

interface RiskTimelineProps {
  sessionId: string;
}

// Each row is coloured by the severity STORED with it (what the pipeline did
// at the time), not by today's bands: the high cutoff moved from 75 to 65 on
// 2026-11-18, and an older turn at 70 was medium and paged nobody.
const DOT_FILL: Record<string, string> = { high: '#dc2626', medium: '#d97706', low: '#16a34a' };

function Sparkline({ points }: { points: TimelinePoint[] }) {
  const w = 220;
  const h = 36;
  // Unknown turns sit in their own lane under the chart: they have no place
  // on a 0-100 axis, and the bottom of that axis would read as "no risk".
  const lane = 12;
  if (points.length < 2) return null;
  const step = w / (points.length - 1);
  const y = (score: number) => h - (score / 100) * h;
  // The line joins scored turns only, and breaks at an unknown one.
  const segments: string[][] = [[]];
  points.forEach((p, i) => {
    if (p.unknown) {
      if (segments[segments.length - 1].length > 0) segments.push([]);
      return;
    }
    segments[segments.length - 1].push(`${(i * step).toFixed(1)},${y(p.entry.risk_score).toFixed(1)}`);
  });
  const hasUnknown = points.some((p) => p.unknown);
  return (
    <svg
      width={w}
      height={hasUnknown ? h + lane : h}
      className="block overflow-visible"
      aria-label={
        hasUnknown
          ? 'Risk score sparkline; unknown turns are marked below the chart and are not plotted as scores'
          : 'Risk score sparkline'
      }
    >
      <line
        x1={0}
        y1={h - (RISK_BANDS.high / 100) * h}
        x2={w}
        y2={h - (RISK_BANDS.high / 100) * h}
        stroke="#fecaca"
        strokeWidth={1}
        strokeDasharray="3,3"
      />
      <line
        x1={0}
        y1={h - (50 / 100) * h}
        x2={w}
        y2={h - (50 / 100) * h}
        stroke="#fde68a"
        strokeWidth={1}
        strokeDasharray="3,3"
      />
      {segments
        .filter((segment) => segment.length > 1)
        .map((segment, i) => (
          <polyline key={i} points={segment.join(' ')} fill="none" stroke="#6366f1" strokeWidth={1.5} />
        ))}
      {points.map((p, i) => {
        if (p.unknown) {
          const cx = i * step;
          const cy = h + lane / 2 + 1;
          return (
            <g key={p.key} data-testid="risk-unknown-marker">
              <title>{`Unknown: ${p.reason}`}</title>
              <rect
                x={cx - 3}
                y={cy - 3}
                width={6}
                height={6}
                transform={`rotate(45 ${cx} ${cy})`}
                fill="#ffffff"
                stroke={UNKNOWN_FILL}
                strokeWidth={1.5}
              />
            </g>
          );
        }
        const s = p.entry.risk_score;
        return s > 0 ? (
          <circle
            key={p.key}
            cx={i * step}
            cy={y(s)}
            r={2.5}
            fill={
              DOT_FILL[p.entry.severity ?? ''] ??
              (s >= RISK_BANDS.high
                ? '#dc2626'
                : s >= RISK_BANDS.medium
                  ? '#d97706'
                  : s >= RISK_BANDS.low
                    ? '#16a34a'
                    : '#9ca3af')
            }
          />
        ) : null;
      })}
    </svg>
  );
}

export default function RiskTimeline({ sessionId }: RiskTimelineProps) {
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState<RiskEntry[] | null>(null);
  // Turns with no risk row at all (the integrity events). Null: that record
  // is not on this database or could not be read, which is said below.
  const [events, setEvents] = useState<IntegrityEvent[] | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    try {
      const [data, integrity] = await Promise.all([
        getJson<{ history: RiskEntry[] }>(`/admin/api/sessions/${sessionId}/risk-history`),
        getJson<SessionIntegrity>(`/admin/api/sessions/${encodeURIComponent(sessionId)}/integrity`).catch(() => null),
      ]);
      setHistory(data.history);
      setEvents(integrity && integrity.recorded ? integrity.events : null);
    } catch (err) {
      // A non-2xx keeps whatever was shown; a network failure clears it.
      if (!(err instanceof HttpError)) setHistory([]);
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  // SessionDetail can be re-pointed at another session without remounting
  // (AdminApp reuses the mounted instance); drop the previous session's
  // history so the timeline never renders stale data under the new session.
  useEffect(() => {
    setHistory(null);
    setEvents(null);
  }, [sessionId]);

  useEffect(() => {
    if (expanded && history === null) void fetchHistory();
  }, [expanded, history, fetchHistory]);

  const points = buildRiskTimeline(history ?? [], events ?? []);
  const unknown = points.filter((p) => p.unknown);
  // What the list shows: every scored turn above 0, and every unknown turn.
  const listed = points.filter((p) => p.unknown || p.entry.risk_score > 0);
  // The peak is over assessed turns only; a screen-only floor is not one.
  const assessed = points.flatMap((p) => (p.unknown ? [] : [p.entry]));
  const maxScore = Math.max(0, ...assessed.map((e) => e.risk_score));
  // Rows that say nothing about how they were scored (before migration 141,
  // or a database without it): not known to be assessments either.
  const notRecorded = (history ?? []).filter((e) => (e.assessment_status ?? null) === null).length;

  return (
    <div className="mb-4 border border-gray-200 bg-gray-50 rounded-lg">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 text-left min-h-[44px]"
        aria-expanded={expanded}
      >
        <span className="text-sm font-semibold text-gray-700 flex items-center gap-2">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <Activity size={16} />
          Risk timeline
          {history !== null && maxScore > 0 && (
            <span
              className={`text-xs font-bold ${storedRiskTextClass(maxScore, assessed.find((e) => e.risk_score === maxScore)?.severity)}`}
            >
              peak {maxScore}/100
            </span>
          )}
          {history !== null && unknown.length > 0 && (
            <span
              className={`inline-flex items-center gap-1 text-xs font-semibold px-1.5 py-0.5 rounded ${UNKNOWN_BADGE_CLASS}`}
              data-testid="risk-unknown-count"
            >
              <HelpCircle size={12} aria-hidden="true" />
              {unknown.length} unknown
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-3 text-sm">
          {loading && <p className="text-gray-500">Loading risk history…</p>}

          {history !== null && points.length === 0 && !loading && (
            <p className="text-gray-500">No messages scored for this session.</p>
          )}

          {history !== null && points.length >= 2 && (
            <div className="bg-white rounded p-3">
              <Sparkline points={points} />
              <p className="text-xs text-gray-400 mt-1">
                {assessed.length} scored messages · dashed lines at {RISK_BANDS.medium} (medium) and {RISK_BANDS.high}{' '}
                (high)
                {unknown.length > 0 && (
                  <>
                    {' '}
                    · <span className="text-violet-800">diamonds under the chart: {unknown.length} unknown</span> (not
                    plotted as scores)
                  </>
                )}
              </p>
            </div>
          )}

          {listed.length > 0 && (
            <div className="bg-white rounded p-3 space-y-2">
              {listed.map((p) => {
                if (p.unknown) {
                  return (
                    <div
                      key={p.key}
                      className="border-b border-gray-100 last:border-0 pb-2 last:pb-0"
                      data-testid="risk-unknown-row"
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`inline-flex items-center gap-1 text-xs font-semibold px-1.5 py-0.5 rounded ${UNKNOWN_BADGE_CLASS}`}
                        >
                          <HelpCircle size={12} aria-hidden="true" />
                          Unknown
                        </span>
                        <span className="text-xs text-gray-700">{p.reason}</span>
                        {p.floor !== null && (
                          <span className="text-xs text-gray-600">
                            screen-only floor {p.floor}
                            {p.floorSeverity ? ` (${p.floorSeverity})` : ''}, not an assessment
                          </span>
                        )}
                        {p.entry?.score_factors?.llm_error && (
                          <span className="text-xs font-mono text-gray-400">{p.entry.score_factors.llm_error}</span>
                        )}
                        <span className="text-xs text-gray-400 ml-auto">{new Date(p.at).toLocaleTimeString()}</span>
                      </div>
                      {p.entry?.score_factors?.keywords && p.entry.score_factors.keywords.length > 0 && (
                        <p className="text-xs text-gray-400 mt-0.5">
                          keywords: {p.entry.score_factors.keywords.join(', ')}
                        </p>
                      )}
                    </div>
                  );
                }
                const e = p.entry;
                const f = e.score_factors ?? {};
                return (
                  <div key={e.history_id} className="border-b border-gray-100 last:border-0 pb-2 last:pb-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`font-bold ${storedRiskTextClass(e.risk_score, e.severity)}`}>
                        {e.risk_score}
                      </span>
                      {e.severity && (
                        <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">{e.severity}</span>
                      )}
                      {f.method && <span className="text-xs font-mono text-gray-400">{f.method}</span>}
                      {f.llm_context && (
                        <span
                          className={`text-xs px-1.5 py-0.5 rounded font-medium ${f.llm_context === 'genuine' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}
                        >
                          {f.llm_context}
                        </span>
                      )}
                      <span className="text-xs text-gray-400 ml-auto">
                        {new Date(e.calculated_at).toLocaleTimeString()}
                      </span>
                    </div>
                    {f.llm_reasoning && <p className="text-xs text-gray-600 mt-0.5">{f.llm_reasoning}</p>}
                    {f.keywords && f.keywords.length > 0 && (
                      <p className="text-xs text-gray-400 mt-0.5">keywords: {f.keywords.join(', ')}</p>
                    )}
                    <RawDerivedWithheldNote marker={e.redaction_withheld} />
                  </div>
                );
              })}
            </div>
          )}

          {history !== null && assessed.length > 0 && listed.length === 0 && (
            <p className="text-gray-500 text-xs">
              All {assessed.length} scored messages came back 0 — no risk signals.
            </p>
          )}

          {history !== null && assessed.length > 0 && unknown.length > 0 && maxScore === 0 && (
            <p className="text-gray-600 text-xs">
              The {assessed.length} scored messages came back 0. {unknown.length} turn
              {unknown.length === 1 ? ' is' : 's are'} unknown: not evidence of no risk.
            </p>
          )}

          {history !== null && (notRecorded > 0 || events === null) && !loading && points.length > 0 && (
            <p className="text-gray-500 text-xs" data-testid="risk-status-not-recorded">
              {notRecorded > 0 &&
                `How ${notRecorded === 1 ? 'one score' : `${notRecorded} of these scores`} was produced is not recorded (before migration 141). `}
              {events === null && 'Turns with no score at all are not recorded for this session on this database.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
