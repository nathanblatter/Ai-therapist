// Care-team panel inside SessionDetail: the participant's pre-session
// check-in, the AI memory summary, and the draft SOAP note with a review
// workflow. Backed by routes/admin/insights.routes.ts (403 for researchers —
// both artifacts derive from unredacted content). Caseworkers get the
// summaries-tier projection: the server omits the SOAP clinical-note draft
// from their GET (docs/caseworker-portal.md C6), so the SOAP/notes sections
// simply do not render. Therapists can additionally seed an authored progress
// note from the AI SOAP draft (slice B).
import { useState, useEffect, useCallback } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, CheckCircle, FileText, AlertTriangle } from 'react-feather';
import PrepBrief from './PrepBrief';
import { getJson, postJson } from '../../shared/http';
import { isCareTeamRole } from '../../../shared/roles';
// Canonical insight shapes live in the server data layer (type-only import,
// erased at build time).
import type { SessionSummary, SoapNote, AffectPoint } from '../../../server/db/insights.queries';
import type { ProgramClientConfig } from '../../../shared/programProfiles';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, ReferenceLine } from 'recharts';

// The therapist's authored progress note for this session (careNotes slice B).
interface AuthoredNote {
  note_id: number;
  status: 'draft' | 'signed' | 'amended';
  author_name: string;
  signed_at: string | null;
  seed_source: 'ai_soap' | null;
}

interface Insights {
  summary: SessionSummary | null;
  affect_curve?: AffectPoint[] | null;
  soap_note?: SoapNote | null;
  soap_status?: 'draft' | 'reviewed';
  soap_reviewed_by?: string | null;
  soap_reviewed_at?: string | null;
  model?: string | null;
  safety_plan?: { plan: Record<string, string[]>; created_at: string } | null;
  scale_responses?: { scale: string; answers: number[]; score: number; created_at: string }[];
  notes_for_next_session?: string | null;
  notes_author?: string | null;
  notes_created_at?: string | null;
  authored_note?: AuthoredNote | null;
}

interface Checkin {
  mood?: number;
  topic?: string;
  goal?: string;
}

interface SessionInsightsPanelProps {
  sessionId: string;
  userRole: string | null;
  sessionStatus?: string;
  checkin?: Checkin | null;
  /** The session's participant, for the pre-session prep digest (null/absent = anonymous). */
  participantUserId?: number | null;
  orgProgram?: ProgramClientConfig | null;
}

const WELFARE_NOTE_LABELS: Record<'subjective' | 'objective' | 'assessment' | 'plan', string> = {
  subjective: 'Needs & Situation',
  objective: 'Resources & Engagement',
  assessment: 'Barriers & Safety (Non-Clinical)',
  plan: 'Action Steps & Follow-Up',
};

export default function SessionInsightsPanel({
  sessionId,
  userRole,
  sessionStatus,
  checkin,
  participantUserId,
  orgProgram = null,
}: SessionInsightsPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [loading, setLoading] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notesDraft, setNotesDraft] = useState('');
  const [notesSaved, setNotesSaved] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);

  const isTherapist = userRole === 'therapist';
  const isCaseworker = userRole === 'caseworker';
  const isWelfare = orgProgram?.programType === 'welfare';
  const isCaseworkerLed = orgProgram?.staffModel === 'caseworker_led';
  const canEditDraft = isTherapist || (isCaseworker && isCaseworkerLed);
  const canView = isCareTeamRole(userRole);

  const fetchInsights = useCallback(async () => {
    setLoading(true);
    setNotFound(false);
    try {
      const data = await getJson<Insights>(`/admin/api/sessions/${sessionId}/insights`);
      setInsights(data);
      setNotesDraft(data.notes_for_next_session ?? '');
    } catch {
      setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (canView && expanded && !insights) void fetchInsights();
  }, [canView, expanded, insights, fetchInsights]);

  if (!canView) return null;
  if (sessionStatus !== 'ended' && !checkin) return null;

  const handleReview = async () => {
    setBusy(true);
    try {
      await postJson(`/admin/api/sessions/${sessionId}/insights/review`);
      await fetchInsights();
    } catch {
      /* a failed review request leaves the panel as it was */
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerate = async () => {
    setBusy(true);
    try {
      setInsights(await postJson<Insights>(`/admin/api/sessions/${sessionId}/insights/regenerate`));
      setNotFound(false);
    } catch {
      /* a failed regenerate leaves the current insights in place */
    } finally {
      setBusy(false);
    }
  };

  const handleSaveNotes = async () => {
    setBusy(true);
    setNotesSaved(false);
    try {
      await postJson(`/admin/api/sessions/${sessionId}/insights/notes`, { notes: notesDraft });
      setInsights((prev) => (prev ? { ...prev, notes_for_next_session: notesDraft } : prev));
      setNotesSaved(true);
    } catch {
      /* a failed save leaves the draft in the textarea */
    } finally {
      setBusy(false);
    }
  };

  // Seed an authored progress note from the AI SOAP draft (idempotent server
  // side: an existing live note for the session is returned instead).
  const handleSeedNote = async () => {
    setBusy(true);
    setSeedError(null);
    try {
      const data = await postJson<{ note: AuthoredNote }>(
        `/admin/api/sessions/${sessionId}/notes/from-insights`,
        undefined,
        { fallback: 'Failed to start the progress note' },
      );
      setInsights((prev) => (prev ? { ...prev, authored_note: data.note } : prev));
    } catch (err: unknown) {
      setSeedError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const summary = insights?.summary;
  const soap = insights?.soap_note;
  const authoredNote = insights?.authored_note ?? null;

  return (
    <div className="mb-4 border border-indigo-200 bg-indigo-50 rounded-lg">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 text-left min-h-[44px]"
        aria-expanded={expanded}
      >
        <span className="text-sm font-semibold text-indigo-900 flex items-center gap-2">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          Session Insights (AI)
          {insights?.soap_status === 'reviewed' && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700 bg-green-100 px-2 py-0.5 rounded">
              <CheckCircle size={12} /> {isWelfare ? 'Note reviewed' : 'SOAP reviewed'}
            </span>
          )}
        </span>
        <span className="text-xs text-indigo-400">
          {canEditDraft ? (isWelfare ? 'case team' : 'therapist only') : 'summary view'}
        </span>
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-4 text-sm">
          {/* Structured pre-session prep digest (ai-therapist-123), keyed by
              participant — only for logged-in participants. Therapist-only:
              the digest quotes clinician notes and crisis history. */}
          {isTherapist && typeof participantUserId === 'number' && <PrepBrief userId={participantUserId} />}

          {checkin && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">Pre-session check-in</h4>
              <div className="bg-white rounded p-3 text-gray-700 space-y-1">
                {checkin.mood !== undefined && (
                  <div>
                    Mood: <strong>{checkin.mood}/10</strong>
                  </div>
                )}
                {checkin.topic && <div>On their mind: &ldquo;{checkin.topic}&rdquo;</div>}
                {checkin.goal && <div>Goal: &ldquo;{checkin.goal}&rdquo;</div>}
              </div>
            </div>
          )}

          {loading && <p className="text-gray-500">Loading insights…</p>}

          {notFound && !loading && (
            <div className="flex items-center gap-3">
              <p className="text-gray-500">No insights generated for this session yet.</p>
              {canEditDraft && sessionStatus === 'ended' && (
                <button
                  onClick={handleRegenerate}
                  disabled={busy}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded text-xs font-medium"
                >
                  Generate now
                </button>
              )}
            </div>
          )}

          {insights?.safety_plan && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">
                Safety plan{' '}
                <span className="font-normal text-xs text-gray-400">
                  created {new Date(insights.safety_plan.created_at).toLocaleString()}
                </span>
              </h4>
              <div className="bg-white rounded p-3 text-gray-700 space-y-2">
                {Object.entries(insights.safety_plan.plan).map(([section, items]) =>
                  Array.isArray(items) && items.length > 0 ? (
                    <div key={section}>
                      <span className="font-medium capitalize">{section.replace(/_/g, ' ')}:</span> {items.join('; ')}
                    </div>
                  ) : null,
                )}
              </div>
            </div>
          )}

          {insights?.scale_responses && insights.scale_responses.length > 0 && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">Screener responses</h4>
              <div className="bg-white rounded p-3 text-gray-700 space-y-1">
                {insights.scale_responses.map((r, i) => (
                  <div key={i}>
                    <span className="font-mono uppercase">{r.scale}</span>: score <strong>{r.score}</strong> (items:{' '}
                    {r.answers.join(', ')}) · {new Date(r.created_at).toLocaleString()}
                    {r.score >= 3 && (
                      <span className="ml-2 text-xs text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded">≥ cutoff</span>
                    )}
                  </div>
                ))}
                <p className="text-xs text-gray-400 pt-1">Screeners, not diagnoses.</p>
              </div>
            </div>
          )}

          {insights?.affect_curve && insights.affect_curve.length >= 2 && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">Emotional trajectory (AI-estimated)</h4>
              <div className="bg-white rounded p-3">
                <ResponsiveContainer width="100%" height={140}>
                  <LineChart data={insights.affect_curve} margin={{ top: 4, right: 8, bottom: 0, left: -20 }}>
                    <XAxis dataKey="turn" tick={{ fontSize: 10 }} label={undefined} />
                    <YAxis domain={[-1, 1]} ticks={[-1, 0, 1]} tick={{ fontSize: 10 }} />
                    <ReferenceLine y={0} stroke="#d1d5db" />
                    <Tooltip
                      formatter={(value, name) => [Number(value ?? 0).toFixed(2), String(name)]}
                      labelFormatter={(turn) => {
                        const pt = insights.affect_curve?.find((p) => p.turn === turn);
                        return `Turn ${turn}${pt?.label ? ` (${pt.label})` : ''}`;
                      }}
                      contentStyle={{ fontSize: 11 }}
                    />
                    <Line
                      type="monotone"
                      dataKey="valence"
                      name="valence"
                      stroke="#4f46e5"
                      strokeWidth={2}
                      dot={{ r: 2 }}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="arousal"
                      name="arousal"
                      stroke="#d97706"
                      strokeWidth={1.5}
                      strokeDasharray="4 3"
                      dot={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
                <p className="text-xs text-gray-400 mt-1">
                  Valence (solid, -1 negative to +1 positive) and arousal (dashed, 0 calm to 1 activated) per
                  participant turn — a model estimate for research review, not a clinical measure.
                </p>
              </div>
            </div>
          )}

          {summary && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">
                Memory summary{summary.headline ? ` — “${summary.headline}”` : ''}
              </h4>
              <div className="bg-white rounded p-3 text-gray-700 space-y-1">
                {summary.safety && (
                  <div className="flex items-start gap-1.5 text-red-700 font-medium">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{summary.safety}</span>
                  </div>
                )}
                {summary.topics && summary.topics.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {summary.topics.map((t) => (
                      <span key={t} className="bg-indigo-100 text-indigo-800 text-xs px-2 py-0.5 rounded">
                        {t}
                      </span>
                    ))}
                  </div>
                )}
                {summary.mood_trajectory && <div>{summary.mood_trajectory}</div>}
                {summary.techniques_helped && summary.techniques_helped.length > 0 && (
                  <div>Helped: {summary.techniques_helped.join(', ')}</div>
                )}
                {summary.follow_up && <div className="text-gray-500">Follow-up: {summary.follow_up}</div>}
              </div>
            </div>
          )}

          {soap && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <h4 className="font-semibold text-gray-700">
                  {isWelfare ? 'Case Support Note Draft' : 'Draft SOAP note'}
                </h4>
                <div className="flex gap-2">
                  <button
                    onClick={handleRegenerate}
                    disabled={busy}
                    className="px-2 py-1 text-xs text-indigo-700 hover:bg-indigo-100 rounded flex items-center gap-1"
                    aria-label="Regenerate insights"
                  >
                    <RefreshCw size={12} /> Regenerate
                  </button>
                  {insights?.soap_status !== 'reviewed' && (
                    <button
                      onClick={handleReview}
                      disabled={busy}
                      className="px-3 py-1 bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white rounded text-xs font-medium"
                    >
                      Mark reviewed
                    </button>
                  )}
                </div>
              </div>
              <div className="bg-white rounded p-3 text-gray-700 space-y-2">
                {(['subjective', 'objective', 'assessment', 'plan'] as const).map((k) =>
                  soap[k] ? (
                    <div key={k}>
                      <span className="font-medium">
                        {isWelfare ? WELFARE_NOTE_LABELS[k] : k.charAt(0).toUpperCase() + k.slice(1)}:
                      </span>{' '}
                      {soap[k]}
                    </div>
                  ) : null,
                )}
                {insights?.soap_status === 'reviewed' && (
                  <p className="text-xs text-green-700 pt-1 border-t border-gray-100">
                    Reviewed by {insights.soap_reviewed_by}
                    {insights.soap_reviewed_at ? ` on ${new Date(insights.soap_reviewed_at).toLocaleString()}` : ''}
                  </p>
                )}
                <p className="text-xs text-gray-400">
                  {isWelfare
                    ? `AI-drafted (${insights?.model}) — non-clinical case support summary; verify before documenting in the client record.`
                    : `AI-drafted (${insights?.model}) — verify before any clinical use.`}
                </p>

                {/* Progress-note / case-note seeding: one live authored note per
                    session; the server is idempotent about it. */}
                <div className="pt-2 border-t border-gray-100">
                  {authoredNote ? (
                    <p className="text-xs text-gray-600 flex items-center gap-1.5">
                      <FileText size={12} aria-hidden="true" />
                      {isWelfare ? 'Case note' : 'Progress note'}{' '}
                      {authoredNote.status === 'signed' ? 'signed' : `in ${authoredNote.status}`} by{' '}
                      {authoredNote.author_name}
                      {authoredNote.signed_at ? ` on ${new Date(authoredNote.signed_at).toLocaleString()}` : ''} — see
                      the client&apos;s Notes panel.
                    </p>
                  ) : (
                    <button
                      onClick={handleSeedNote}
                      disabled={busy}
                      className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded text-xs font-medium flex items-center gap-1.5"
                    >
                      <FileText size={12} aria-hidden="true" />{' '}
                      {isWelfare ? 'Start case note from this draft' : 'Start progress note from this draft'}
                    </button>
                  )}
                  {seedError && (
                    <p className="text-xs text-red-600 mt-1" role="alert">
                      {seedError}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {canEditDraft && insights && (
            <div>
              <h4 className="font-semibold text-gray-700 mb-1">Notes for next session</h4>
              <div className="bg-white rounded p-3 space-y-2">
                <textarea
                  value={notesDraft}
                  onChange={(e) => {
                    setNotesDraft(e.target.value);
                    setNotesSaved(false);
                  }}
                  placeholder={
                    isWelfare
                      ? "Guidance for the AI in this client's next session (private — never shown to them)…"
                      : "Guidance for the AI in this participant's next session (private — never shown to them)…"
                  }
                  maxLength={1000}
                  rows={3}
                  className="w-full text-sm border border-gray-200 rounded p-2 text-gray-700"
                />
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleSaveNotes}
                    disabled={busy}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded text-xs font-medium"
                  >
                    Save notes
                  </button>
                  {notesSaved && <span className="text-xs text-green-700">Saved</span>}
                  {insights.notes_author && (
                    <span className="text-xs text-gray-400">
                      last set by {insights.notes_author}
                      {insights.notes_created_at ? ` on ${new Date(insights.notes_created_at).toLocaleString()}` : ''}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
