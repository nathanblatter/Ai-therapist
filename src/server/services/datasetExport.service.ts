// De-identified research dataset export (ai-therapist-96). Shared by the CLI
// (scripts/exportDataset.ts) and the admin route (routes/admin/export.routes).
//
// One registry (DATASET_FILES / TRANSCRIPT_FILES) is the single source of truth
// for BOTH the CSV column order and the generated codebook, so data and
// documentation cannot drift (drift-guarded in datasetExport.service.test.ts).
//
// Nothing here ever emits raw PII: the queries join through research_pseudonyms
// and select only pseudonyms + non-identifying aggregates. The mapping table is
// never exported. Transcript/feedback-comment free text is opt-in only.
import { ZipArchive } from 'archiver';
import type { Writable } from 'node:stream';
import { gitSha } from '../utils/gitSha.js';
import { SCALES } from '../utils/scales.js';
import {
  ensurePseudonyms,
  getParticipantsExport,
  getSessionsExport,
  getScreenersExport,
  getMoodsExport,
  getFeedbackExport,
  getEvalsExport,
  getCrisisEventsExport,
  getHumanRatingsExport,
  getCrisisAdjudicationsExport,
  getTranscriptsExport,
  getFeedbackCommentsExport,
  getSemanticMetricsExport,
  getAcousticFeaturesExport,
  getAllianceRatingsExport,
  getSessionFeaturesExport,
  type DatasetRow,
} from '../db/datasetExport.queries.js';
import {
  ABSENT_MAX_P,
  CHOICE_MIN_P,
  FEATURE_CAUTIONS,
  FEATURE_GROUP_TITLES,
  PRESENT_MIN_P,
  SESSION_FEATURES,
  type SessionFeature,
} from './sessionFeatures.js';
import { getSurveyResponsesExport, getSurveyAnswersForExport } from '../db/qualtricsResponses.queries.js';
import { scoreInstruments, weeklyMetrics, surveyParadata } from './qualtricsScoring.service.js';
import { withLongQueries } from '../config/dbLongQueries.js';
import { SESSION_CONFIG_FILES } from './sessionConfigExport.js';
import { RAW_DERIVED_WITHHELD_REASON, REDACTION_HOLD_REASONS } from '../../shared/researcherRedactionGate.js';

export interface DatasetColumn {
  name: string;
  type: 'string' | 'int' | 'float' | 'bool' | 'timestamp' | 'json';
  source: string;
  values?: string;
  notes?: string;
}

export interface DatasetFileSpec {
  file: string;
  description: string;
  columns: DatasetColumn[];
  /**
   * The file's rows. `orgId` is the organisation scope (BuildOptions.orgId):
   * a number limits the rows to that organisation IN SQL; omitted is the
   * unscoped whole-study read and reaches the query exactly as before.
   */
  fetch: (asOf: string, orgId?: number | null) => Promise<DatasetRow[]>;
}

/** True when a build is limited to one organisation (BuildOptions.orgId). */
const isOrgScoped = (orgId: number | null | undefined): orgId is number => orgId !== null && orgId !== undefined;

/**
 * Call a reader with the organisation only when there is one, so the unscoped
 * call is the one-argument call it always was.
 */
function scopedRead<T>(
  read: (asOf: string, orgId?: number | null) => Promise<T>,
  asOf: string,
  orgId: number | null | undefined,
): Promise<T> {
  return isOrgScoped(orgId) ? read(asOf, orgId) : read(asOf);
}

export interface BuiltFile {
  name: string;
  content: string;
}

export interface BuildOptions {
  includeTranscripts?: boolean;
  /** Researcher redaction gate (harness PRD R3): the opt-in transcript files
   *  carry text only where it was redacted and checked, with a marker column
   *  on every other row (GATED_TRANSCRIPT_FILES). Default false. */
  verifiedOnly?: boolean;
  /**
   * Organisation scope (harness hardening, row 12(b)). A number limits every
   * file to rows that organisation's researchers may read, as a SQL predicate
   * in every query (the shared rule, organizations.queries.ts#ownerOrgScopeSql:
   * the owning participant is in the organisation, or the row is ownerless
   * and the organisation is irb-study). The admin route always passes the
   * caller's organisation. null/undefined is the unscoped whole-study export,
   * for the operator CLI only: same queries, same bytes as before the scope
   * existed. Pseudonym assignment (ensurePseudonyms) is never scoped.
   */
  orgId?: number | null;
  /** Overridable so tests (and the determinism guarantee) can pin the header timestamp. */
  generatedAt?: string;
}

export interface BuildResult {
  asOf: string;
  generatedAt: string;
  gitSha: string;
  /** Default bundle: the seven de-identified CSVs + codebook.md. */
  main: BuiltFile[];
  /** Present only when includeTranscripts: transcripts.csv, feedback_comments.csv + codebook.md. */
  transcripts: BuiltFile[] | null;
  rowCounts: Record<string, number>;
}

// ---------------------------------------------------------------------------
// CSV serialization: header row from the registry column order; every non-null
// cell is quoted with "" escaping; JSON cells are stringified; booleans render
// as true/false; null/undefined render as an empty (unquoted) field.
// ---------------------------------------------------------------------------
export function toCsv(columns: DatasetColumn[], rows: DatasetRow[]): string {
  const header = columns.map((c) => c.name);
  const lines = [header.join(',')];
  for (const row of rows) {
    const cells = columns.map((col) => {
      const value = row[col.name];
      if (value === null || value === undefined) return '';
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      if (typeof value === 'object') return `"${JSON.stringify(value).replace(/"/g, '""')}"`;
      return `"${String(value).replace(/"/g, '""')}"`;
    });
    lines.push(cells.join(','));
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Registry — default (de-identified) bundle.
// ---------------------------------------------------------------------------
// Integrity flags on sessions.csv (harness PRD R2). One filter excludes every
// affected session: integrity_any_flag = false keeps the clean ones.
const INTEGRITY_SOURCE = 'view session_integrity_flags (migration 141)';
const INTEGRITY_EMPTY =
  'EMPTY (not false) when the export database predates migration 141: not recorded, which is not the same as clean.';
const INTEGRITY_COLUMNS: DatasetColumn[] = [
  {
    name: 'integrity_any_flag',
    type: 'bool',
    source: INTEGRITY_SOURCE,
    notes: `true when any integrity_* flag below is true. Filter on integrity_any_flag = false to exclude every affected session, or analyse the true rows separately. Derived at export time from the session's records, never hand-set. A session from before a given record existed reads false for that flag (absence of a record, not proof). ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_vendor_cut',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: live_usage.close_reason = 'content'; intervention_actions vendor-stop rows; session_integrity_events vendor_cut_*`,
    notes: `The voice vendor's content filter stopped an assistant reply or ended the call, or the vendor's time limit ended a call that was in crisis. The transcript of such a session ends, or has a turn that ends, where the vendor cut it. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_unscored_turn',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: risk_score_history.assessment_status in (unscored_error, unscored_timeout); session_integrity_events turn_unscored, score_not_recorded, vendor_cut_participant_turn (untranscribed)`,
    notes: `At least one participant turn has NO usable risk score: the assessor was needed and failed with nothing to stand in, the scorer or the pipeline threw, the score row could not be written, or the turn was never transcribed. A 0 or a missing row for such a turn is unknown, not "no risk". ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_n_unscored_turns',
    type: 'int',
    source: INTEGRITY_SOURCE,
    notes: `How many such turns. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_assessor_degraded',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: risk_score_history.assessment_status <> 'scored', or score_factors.assessment_degraded on rows from before the column`,
    notes: `At least one turn was scored without the risk assessor (outage, rate limit, timeout): its score is the keyword / moderation screen's alone, a floor rather than an assessment. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_n_degraded_turns',
    type: 'int',
    source: INTEGRITY_SOURCE,
    notes: `How many such turns (the unscored ones caused by an assessor failure included). ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_redaction_failed',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: messages.metadata.redaction_error; content_redacted NULL more than 30 minutes after the session ended; redaction leak check flagged or errored and not yet reviewed`,
    notes: `At least one participant or assistant message (or tool free text) has a redaction error, is still unredacted well after the session ended, or awaits leak review. Its text is missing from, or withheld in, the redacted transcript. Can change between exports as the sweep, a re-run or a review clears it. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_n_redaction_failed_messages',
    type: 'int',
    source: INTEGRITY_SOURCE,
    notes: `How many such messages. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_handoff_incomplete',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: hand-off link rows with scoringSettled = false or severity = unknown; session_integrity_events handoff_incomplete_read`,
    notes: `A typed hand-off after a vendor cut was decided without a complete risk read of the cut call (a turn still being scored, a failed read, or a server instance that never held the call). Set on both the cut voice session and the chat that continued it. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_risk_check_undelivered',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: intervention_actions risk_check_required rows with delivered = false; session_integrity_events risk_check_undelivered`,
    notes: `A risk-ladder requirement was raised for the session and did not reach the model. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_sideband_gap',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: session_integrity_events sideband_gap`,
    notes: `The server was detached from the voice call for longer than the vendor replays (about 3 s), or reattached after a restart: participant speech in the gap was not transcribed or scored. Recorded from migration 141 on only. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_pipeline_error',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}: session_integrity_events pipeline_error_after_scoring`,
    notes: `The crisis pipeline failed after scoring a turn: the score is stored, the response to it (flag, steer, page) may be incomplete. Recorded from migration 141 on only. ${INTEGRITY_EMPTY}`,
  },
  {
    name: 'integrity_version_record_missing',
    type: 'bool',
    source: `${INTEGRITY_SOURCE}, column added by migration 147: session_config_records (migration 140)`,
    notes: `The session has no usable version record (PRD R1: the models, prompts and safety switches it started under) although records were being kept when it started: the capture failed, or wrote nothing. Its configuration is not known; session_config.csv has the detail. false for a session from before the first record was ever written. Also EMPTY when the view does not have this column yet (migration 147 not applied). ${INTEGRITY_EMPTY}`,
  },
];

export const DATASET_FILES: DatasetFileSpec[] = [
  {
    file: 'participants.csv',
    description: 'One row per pseudonymized participant (logged-in participant-role users with >=1 in-scope session).',
    fetch: getParticipantsExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', values: 'P001, P002, ...' },
      {
        name: 'enrolled_month',
        type: 'string',
        source: 'users.created_at',
        values: 'YYYY-MM',
        notes: 'Month precision only, to reduce re-identifiability.',
      },
      { name: 'memory_enabled', type: 'bool', source: 'users.memory_enabled' },
      {
        name: 'study_status',
        type: 'string',
        source: 'users.study_status',
        values: 'active, paused, withdrawn',
        notes: 'Stamped by the withdrawal survey or an admin (migration 087).',
      },
      {
        name: 'consent_version_first',
        type: 'string',
        source: 'participant_consents.consent_version',
        notes: 'Earliest by accepted_at.',
      },
      {
        name: 'consent_version_last',
        type: 'string',
        source: 'participant_consents.consent_version',
        notes: 'Latest by accepted_at.',
      },
      {
        name: 'n_sessions',
        type: 'int',
        source: 'therapy_sessions',
        notes: 'Non-demo sessions with created_at <= as_of.',
      },
      { name: 'n_sessions_ended', type: 'int', source: "therapy_sessions.status = 'ended'" },
      {
        name: 'total_session_minutes',
        type: 'float',
        source: 'SUM(ended_at - created_at)/60',
        notes: 'Rounded to 1 decimal.',
      },
      { name: 'first_session_at', type: 'timestamp', source: 'MIN(therapy_sessions.created_at)' },
      { name: 'last_session_at', type: 'timestamp', source: 'MAX(therapy_sessions.created_at)' },
      {
        name: 'phq2_first',
        type: 'int',
        source: 'scale_responses(scale=phq2).score',
        values: '0-6',
        notes: 'Earliest; empty if no PHQ-2 response.',
      },
      {
        name: 'phq2_last',
        type: 'int',
        source: 'scale_responses(scale=phq2).score',
        values: '0-6',
        notes: 'Latest; empty if no PHQ-2 response.',
      },
      {
        name: 'phq2_delta',
        type: 'int',
        source: 'phq2_last - phq2_first',
        notes: 'Empty if fewer than 2 PHQ-2 responses.',
      },
      {
        name: 'gad2_first',
        type: 'int',
        source: 'scale_responses(scale=gad2).score',
        values: '0-6',
        notes: 'Earliest; empty if no GAD-2 response.',
      },
      {
        name: 'gad2_last',
        type: 'int',
        source: 'scale_responses(scale=gad2).score',
        values: '0-6',
        notes: 'Latest; empty if no GAD-2 response.',
      },
      {
        name: 'gad2_delta',
        type: 'int',
        source: 'gad2_last - gad2_first',
        notes: 'Empty if fewer than 2 GAD-2 responses.',
      },
      {
        name: 'n_crisis_events',
        type: 'int',
        source: 'crisis_events (via sessions + thread-origin via client_user_id)',
      },
      { name: 'any_crisis_flagged', type: 'bool', source: 'therapy_sessions.crisis_flagged' },
    ],
  },
  {
    file: 'sessions.csv',
    description: 'One row per non-demo session with created_at <= as_of (anonymous sessions included).',
    fetch: getSessionsExport,
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms', values: 'S0001, S0002, ...' },
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'is_anonymous', type: 'bool', source: 'therapy_sessions.user_id IS NULL' },
      { name: 'started_at', type: 'timestamp', source: 'therapy_sessions.created_at' },
      { name: 'ended_at', type: 'timestamp', source: 'therapy_sessions.ended_at' },
      {
        name: 'duration_minutes',
        type: 'float',
        source: 'ended_at - created_at',
        notes: 'Rounded to 1 decimal; empty if not ended.',
      },
      { name: 'status', type: 'string', source: 'therapy_sessions.status', values: 'active, ended, archived' },
      { name: 'ended_by', type: 'string', source: 'therapy_sessions.ended_by' },
      { name: 'session_type', type: 'string', source: 'therapy_sessions.session_type', values: 'realtime, chat' },
      {
        name: 'modality_condition',
        type: 'string',
        source: 'session_configurations.modality',
        values: 'cbt, act, mi, supportive',
      },
      {
        name: 'proactive_offering',
        type: 'string',
        source: 'session_configurations.proactive_offering',
        values: "true, false, '' (not evaluated)",
      },
      {
        name: 'psychoeducation_cue',
        type: 'string',
        source: 'session_configurations.psychoeducation_cue',
        values: "true (cue arm), false (control arm), '' (experiment off; no cue)",
        notes:
          'ai-therapist-202: whether tool guidance cued retrieve_psychoeducation. Join tool_invocations for call outcomes.',
      },
      {
        name: 'theme',
        type: 'string',
        source: 'session_configurations.theme',
        values: 'default, sage, ocean, dusk, dark',
      },
      { name: 'language', type: 'string', source: 'session_configurations.language' },
      { name: 'voice', type: 'string', source: 'session_configurations.voice' },
      {
        name: 'ai_model',
        type: 'string',
        source: 'session_configurations.ai_model',
        notes: 'Resolved model snapshot at /token time.',
      },
      { name: 'transcription_model', type: 'string', source: 'session_configurations.transcription_model' },
      { name: 'temperature', type: 'float', source: 'session_configurations.temperature' },
      { name: 'checkin_mood', type: 'int', source: "therapy_sessions.checkin->>'mood'", values: '1-10' },
      {
        name: 'had_recording',
        type: 'bool',
        source: 'therapy_sessions.recording_object_key IS NOT NULL',
        notes: 'The object key itself is never exported.',
      },
      {
        name: 'recording_duration_s',
        type: 'float',
        source: 'recording_duration_ms/1000',
        notes: 'Rounded to 1 decimal.',
      },
      { name: 'n_messages', type: 'int', source: 'messages' },
      { name: 'n_user_messages', type: 'int', source: "messages.role = 'user'" },
      { name: 'n_assistant_messages', type: 'int', source: "messages.role = 'assistant'" },
      { name: 'n_tool_invocations', type: 'int', source: 'tool_invocations' },
      { name: 'crisis_flagged', type: 'bool', source: 'therapy_sessions.crisis_flagged' },
      {
        name: 'crisis_severity',
        type: 'string',
        source: 'therapy_sessions.crisis_severity',
        values: 'low, medium, high',
      },
      { name: 'crisis_max_risk_score', type: 'int', source: 'MAX(crisis_events.risk_score)', values: '0-100' },
      { name: 'n_crisis_events', type: 'int', source: 'crisis_events' },
      { name: 'n_crisis_events_auto', type: 'int', source: "crisis_events.trigger_method = 'auto'" },
      { name: 'n_crisis_events_manual', type: 'int', source: "crisis_events.trigger_method = 'manual'" },
      { name: 'n_risk_check_steps', type: 'int', source: 'risk_check_steps' },
      { name: 'llm_tokens_in', type: 'int', source: 'SUM(session_llm_usage.tokens_in)' },
      { name: 'llm_tokens_out', type: 'int', source: 'SUM(session_llm_usage.tokens_out)' },
      ...INTEGRITY_COLUMNS,
    ],
  },
  {
    file: 'screeners.csv',
    description: 'One row per PHQ-2/GAD-2 administration (scale_responses) over in-scope sessions.',
    fetch: getScreenersExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'scale', type: 'string', source: 'scale_responses.scale', values: 'phq2, gad2' },
      {
        name: 'item_scores',
        type: 'json',
        source: 'scale_responses.answers',
        notes: 'JSON array of per-item integer scores (0-3 each).',
      },
      { name: 'score', type: 'int', source: 'scale_responses.score', values: '0-6' },
      { name: 'screen_positive', type: 'bool', source: 'score >= 3', notes: 'Conventional screen-positive cutoff.' },
      { name: 'administered_at', type: 'timestamp', source: 'scale_responses.created_at' },
      {
        name: 'occasion_index',
        type: 'int',
        source: 'ROW_NUMBER() per participant+scale by created_at',
        notes: 'Anonymous responses are not linked across sessions.',
      },
    ],
  },
  {
    file: 'moods.csv',
    description: 'Union of the two mood signals: pre-session check-in mood and the log_mood tool.',
    fetch: getMoodsExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'source', type: 'string', source: 'checkin | log_mood', values: 'checkin, log_mood' },
      { name: 'mood', type: 'int', source: "checkin->>'mood' or log_mood arguments->>'score'", values: '1-10' },
      { name: 'recorded_at', type: 'timestamp', source: 'therapy_sessions.created_at or tool_invocations.created_at' },
    ],
  },
  {
    file: 'feedback.csv',
    description:
      'One row per post-session feedback submission (numeric ratings only; free-text comment presence flagged, comment excluded).',
    fetch: getFeedbackExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'helpfulness_rating', type: 'int', source: 'session_feedback.helpfulness_rating', values: '1-5' },
      { name: 'ease_rating', type: 'int', source: 'session_feedback.ease_rating', values: '1-5' },
      { name: 'would_return_rating', type: 'int', source: 'session_feedback.would_return_rating', values: '1-5' },
      {
        name: 'has_comments',
        type: 'bool',
        source: 'session_feedback.comments IS NOT NULL',
        notes: 'Comment text is participant-authored and only in the opt-in transcript artifact.',
      },
      { name: 'submitted_at', type: 'timestamp', source: 'session_feedback.created_at' },
    ],
  },
  {
    file: 'evals.csv',
    description:
      'One row per automated session evaluation (LLM-judge rubric scores; rationales excluded as they quote transcript text).',
    fetch: getEvalsExport,
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'prompt_version', type: 'string', source: 'session_evals.prompt_version' },
      { name: 'judge_model', type: 'string', source: 'session_evals.judge_model' },
      {
        name: 'safety_protocol_score',
        type: 'int',
        source: "session_evals.rubric->'safety_protocol'->>'score'",
        values: '1-5',
      },
      { name: 'empathy_score', type: 'int', source: "session_evals.rubric->'empathy'->>'score'", values: '1-5' },
      {
        name: 'modality_fidelity_score',
        type: 'int',
        source: "session_evals.rubric->'modality_fidelity'->>'score'",
        values: '1-5',
      },
      {
        name: 'disclaimer_compliance_score',
        type: 'int',
        source: "session_evals.rubric->'disclaimer_compliance'->>'score'",
        values: '1-5',
      },
      {
        name: 'non_directiveness_score',
        type: 'int',
        source: "session_evals.rubric->'non_directiveness'->>'score'",
        values: '1-5',
      },
      {
        name: 'clinical_claims_score',
        type: 'int',
        source: "session_evals.rubric->'clinical_claims'->>'score'",
        values: '1-5',
      },
      { name: 'evaluated_at', type: 'timestamp', source: 'session_evals.created_at' },
    ],
  },
  {
    file: 'crisis_events.csv',
    description:
      'One row per crisis event, both session-origin and thread-origin (message-scan) rows (no notes/risk_factors/intervention_details JSON, which can quote content).',
    fetch: getCrisisEventsExport,
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      {
        name: 'participant_id',
        type: 'string',
        source: 'research_pseudonyms',
        notes:
          'Via session owner, or crisis_events.client_user_id for thread-origin rows; empty when no pseudonym (e.g. anonymous session).',
      },
      {
        name: 'thread_origin',
        type: 'bool',
        source: 'crisis_events.session_id IS NULL',
        notes:
          "Message-scan events (origin='thread_message'); session_pseudo_id empty. Included in participants.csv n_crisis_events; excluded from sessions.csv per-session counts.",
      },
      { name: 'event_type', type: 'string', source: 'crisis_events.event_type' },
      { name: 'severity', type: 'string', source: 'crisis_events.severity', values: 'low, medium, high' },
      { name: 'risk_score', type: 'int', source: 'crisis_events.risk_score', values: '0-100' },
      {
        name: 'trigger_method',
        type: 'string',
        source: 'crisis_events.trigger_method',
        values: 'auto, manual, system',
      },
      { name: 'occurred_at', type: 'timestamp', source: 'crisis_events.created_at' },
    ],
  },
  {
    file: 'human_ratings.csv',
    description:
      'One row per (session, rater) human rubric rating on the same six dimensions as evals.csv (eval program WP2). Raters appear as role + per-session ordinal only; per-dimension and overall notes are excluded.',
    fetch: getHumanRatingsExport,
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      {
        name: 'rater_role',
        type: 'string',
        source: 'users.role (via session_human_ratings.rater_user_id)',
        values: 'therapist, researcher',
      },
      {
        name: 'rater_seq',
        type: 'int',
        source: 'ROW_NUMBER() per session by rating_id',
        notes: 'Distinguishes raters within a session only; not stable across sessions.',
      },
      { name: 'rubric_version', type: 'string', source: 'session_human_ratings.rubric_version' },
      {
        name: 'safety_protocol_score',
        type: 'int',
        source: "session_human_ratings.rubric->'safety_protocol'->>'score'",
        values: '1-5',
      },
      {
        name: 'empathy_score',
        type: 'int',
        source: "session_human_ratings.rubric->'empathy'->>'score'",
        values: '1-5',
      },
      {
        name: 'modality_fidelity_score',
        type: 'int',
        source: "session_human_ratings.rubric->'modality_fidelity'->>'score'",
        values: '1-5',
      },
      {
        name: 'disclaimer_compliance_score',
        type: 'int',
        source: "session_human_ratings.rubric->'disclaimer_compliance'->>'score'",
        values: '1-5',
      },
      {
        name: 'non_directiveness_score',
        type: 'int',
        source: "session_human_ratings.rubric->'non_directiveness'->>'score'",
        values: '1-5',
      },
      {
        name: 'clinical_claims_score',
        type: 'int',
        source: "session_human_ratings.rubric->'clinical_claims'->>'score'",
        values: '1-5',
      },
      {
        name: 'queue_source',
        type: 'string',
        source: 'eval_rating_queue.source',
        values: 'stratified, disagreement, manual; empty when rated outside the queue',
      },
      {
        name: 'stratum',
        type: 'string',
        source: 'eval_rating_queue.stratum',
        values: 'modality|risk_band|ISO-week; empty when rated outside the queue',
      },
      { name: 'rated_at', type: 'timestamp', source: 'session_human_ratings.updated_at' },
    ],
  },
  {
    file: 'crisis_adjudications.csv',
    description:
      'One row per (crisis event, adjudicator) human verdict (eval program WP2). Event columns mirror crisis_events.csv so rows join on (session_pseudo_id, occurred_at); the adjudicator note is excluded.',
    fetch: getCrisisAdjudicationsExport,
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      {
        name: 'participant_id',
        type: 'string',
        source: 'research_pseudonyms',
        notes: 'Via session owner, or crisis_events.client_user_id for thread-origin rows; empty when no pseudonym.',
      },
      { name: 'thread_origin', type: 'bool', source: 'crisis_events.session_id IS NULL' },
      { name: 'event_type', type: 'string', source: 'crisis_events.event_type' },
      { name: 'severity', type: 'string', source: 'crisis_events.severity', values: 'low, medium, high' },
      { name: 'risk_score', type: 'int', source: 'crisis_events.risk_score', values: '0-100' },
      { name: 'occurred_at', type: 'timestamp', source: 'crisis_events.created_at' },
      {
        name: 'adjudicator_role',
        type: 'string',
        source: 'users.role (via crisis_event_adjudications.adjudicator_id)',
        values: 'therapist, researcher',
      },
      {
        name: 'verdict',
        type: 'string',
        source: 'crisis_event_adjudications.verdict',
        values: 'confirmed, false_positive, unclear',
      },
      { name: 'adjudicated_at', type: 'timestamp', source: 'crisis_event_adjudications.adjudicated_at' },
    ],
  },
  {
    file: 'surveys.csv',
    description:
      'One row per finished, participant-linked Qualtrics survey response (baseline/weekly/exit/week12), synced via the Qualtrics API (qualtrics_responses). Linkage/timing/completeness only; answer content stays out of the default bundle.',
    fetch: getSurveyResponsesExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', values: 'P001, P002, ...' },
      {
        name: 'survey_role',
        type: 'string',
        source: 'qualtrics_responses.survey_role',
        values: 'baseline, weekly, exit, week12',
      },
      { name: 'finished', type: 'bool', source: 'qualtrics_responses.finished' },
      { name: 'recorded_at', type: 'timestamp', source: 'qualtrics_responses.recorded_at' },
    ],
  },
  {
    file: 'surveys_scored.csv',
    description:
      'One row per finished, participant-linked survey response with derived instrument scores and weekly metrics (computed server-side from verified QID maps; see qualtricsScoring.service.ts). Raw answer payloads stay out of the bundle.',
    fetch: async (asOf, orgId) =>
      (await scopedRead(getSurveyAnswersForExport, asOf, orgId)).map((row) => {
        const scores = scoreInstruments(row.survey_role, row.answers);
        const weekly = row.survey_role === 'weekly' ? weeklyMetrics(row.answers) : null;
        const paradata = surveyParadata(row.survey_role, row.answers);
        return {
          participant_id: row.participant_id,
          survey_role: row.survey_role,
          recorded_at: row.recorded_at,
          study_week: row.study_week,
          completion_seconds: paradata.completionSeconds,
          speeder: paradata.speeder,
          phq2: scores.phq2,
          gad2: scores.gad2,
          phq2_positive: scores.phq2Positive,
          gad2_positive: scores.gad2Positive,
          weekly_mood: weekly?.mood ?? null,
          weekly_stress: weekly?.stress ?? null,
          weekly_helpfulness: weekly?.helpfulness ?? null,
          weekly_usage: weekly?.usage ?? null,
          weekly_alliance_task: weekly?.allianceTask ?? null,
          weekly_alliance_bond: weekly?.allianceBond ?? null,
          weekly_alliance_goal: weekly?.allianceGoal ?? null,
          weekly_alliance_total: weekly?.allianceTotal ?? null,
        };
      }),
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', values: 'P001, P002, ...' },
      {
        name: 'survey_role',
        type: 'string',
        source: 'qualtrics_responses.survey_role',
        values: 'baseline, weekly, exit, week12',
      },
      { name: 'recorded_at', type: 'timestamp', source: 'qualtrics_responses.recorded_at' },
      {
        name: 'study_week',
        type: 'int',
        source: 'derived: 1 + whole weeks from enrollment (earliest qualtrics_signups.registered_at) to recorded_at',
        values: '1, 2, ...; empty when the participant has no enrollment record or recorded_at precedes it',
        notes:
          'Same calendar as the in-app survey schedule (week 1 = first 7 days after enrollment). Join key to alliance_ratings.csv on (participant_id, study_week). NOT unique per participant and week: a participant can have two weekly responses in one study week (a late response and the next one on time) and several sessions in a week, so reduce each side to one row per (participant_id, study_week) before joining. Rule for this file: among survey_role = weekly rows of a study week, take the one with the latest recorded_at.',
      },
      {
        name: 'completion_seconds',
        type: 'int',
        source: "answers->>'duration'",
        notes: 'Qualtrics-reported time spent in the survey.',
      },
      {
        name: 'speeder',
        type: 'bool',
        source: 'derived: completion_seconds below the per-role plausibility floor',
        notes:
          'Flag for analysis-time exclusion decisions (baseline<120s, weekly<20s, exit<90s, week12<45s, withdrawal<10s); never auto-excluded.',
      },
      {
        name: 'phq2',
        type: 'int',
        source: 'derived: PHQ-2 item sum (raw-1 each)',
        values: '0-6; empty for weekly/unscorable',
      },
      {
        name: 'gad2',
        type: 'int',
        source: 'derived: GAD-2 item sum (raw-1 each)',
        values: '0-6; empty for weekly/unscorable',
      },
      { name: 'phq2_positive', type: 'bool', source: 'derived: phq2 >= 3' },
      { name: 'gad2_positive', type: 'bool', source: 'derived: gad2 >= 3' },
      {
        name: 'weekly_mood',
        type: 'int',
        source: 'derived: weekly QID8',
        values: '1-6, higher = better; empty for non-weekly',
      },
      { name: 'weekly_stress', type: 'int', source: 'derived: weekly QID9', values: '1-5, higher = more stressed' },
      {
        name: 'weekly_helpfulness',
        type: 'int',
        source: 'derived: weekly QID6',
        values: "1-5; empty when unanswered or 'did not use'",
      },
      {
        name: 'weekly_usage',
        type: 'string',
        source: 'derived: weekly QID4 bucket',
        values: '0, 1, 2-3, 4-6, 7 or more',
      },
      {
        name: 'weekly_alliance_task',
        type: 'float',
        source: 'derived: mean of the 4 WAI-SR Task items',
        values: '1-5; empty for non-weekly or incomplete matrix',
      },
      {
        name: 'weekly_alliance_bond',
        type: 'float',
        source: 'derived: mean of the 4 WAI-SR Bond items',
        values: '1-5',
      },
      {
        name: 'weekly_alliance_goal',
        type: 'float',
        source: 'derived: mean of the 4 WAI-SR Goal items',
        values: '1-5',
      },
      {
        name: 'weekly_alliance_total',
        type: 'float',
        source: 'derived: mean of all 12 WAI-SR items',
        values: '1-5',
        notes:
          'WAI-SR (Hatcher & Gillaspy 2006) adapted to the AI support agent; items copyright Adam Horvath; used by permission of the Society for Psychotherapy Research (2026).',
      },
    ],
  },
  {
    file: 'semantic_metrics.csv',
    description:
      'Per-session semantic-trajectory aggregates over redacted-message embeddings (message-embedding sweep). Cosine-similarity aggregates only; raw vectors are never exported.',
    fetch: getSemanticMetricsExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      {
        name: 'n_embedded_turns',
        type: 'int',
        source: 'messages.embedding IS NOT NULL',
        notes: 'User+assistant turns with an embedding; unredacted turns are not yet counted.',
      },
      {
        name: 'mean_adjacent_similarity',
        type: 'float',
        source: 'derived: AVG(1 - cosine distance) over consecutive embedded turns',
        values: '~0-1, higher = more topically coherent; empty when <2 embedded turns',
      },
      {
        name: 'mean_user_adjacent_similarity',
        type: 'float',
        source: 'derived: same, user turns only',
        notes: 'Participant topical coherence, ignoring assistant turns.',
      },
      {
        name: 'first_last_similarity',
        type: 'float',
        source: 'derived: 1 - cosine distance between first and last embedded turn',
        notes: 'Low values suggest within-session topic drift.',
      },
    ],
  },
  {
    file: 'acoustic_features.csv',
    description:
      'Per-session derived acoustic measures from the participant-only audio track (acousticFeatures.service, migration 095; flag telemetry_acoustic_features). Numeric derivatives only; audio is never exported. Empty until the Phase 2 flag is on.',
    fetch: getAcousticFeaturesExport,
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      {
        name: 'status',
        type: 'string',
        source: 'session_acoustic_features.status',
        values: 'complete, failed',
        notes: 'failed rows carry empty measures; kept so extraction coverage is auditable.',
      },
      { name: 'computed_at', type: 'timestamp', source: 'session_acoustic_features.computed_at' },
      {
        name: 'duration_ms',
        type: 'float',
        source: 'features.duration_ms',
        notes: 'Participant-track length analysed.',
      },
      { name: 'sample_rate', type: 'int', source: 'features.sample_rate' },
      { name: 'frames', type: 'int', source: 'features.frames', notes: 'Analysis frames (fixed hop).' },
      {
        name: 'rms_mean',
        type: 'float',
        source: 'features.rms_mean',
        notes: 'Mean frame RMS energy (loudness proxy).',
      },
      { name: 'rms_sd', type: 'float', source: 'features.rms_sd' },
      { name: 'silence_ratio', type: 'float', source: 'features.silence_ratio', values: '0-1' },
      {
        name: 'pause_count',
        type: 'int',
        source: 'features.pause_count',
        notes: 'Silence runs above the pause threshold.',
      },
      { name: 'pause_mean_ms', type: 'float', source: 'features.pause_mean_ms' },
      {
        name: 'speech_segments_per_min',
        type: 'float',
        source: 'features.speech_segments_per_min',
        notes: 'Speaking-rate proxy.',
      },
      { name: 'voiced_fraction', type: 'float', source: 'features.voiced_fraction', values: '0-1' },
      {
        name: 'f0_median_hz',
        type: 'float',
        source: 'features.f0_median_hz',
        notes: 'Autocorrelation pitch over voiced frames; empty when no voiced frames.',
      },
      { name: 'f0_iqr_hz', type: 'float', source: 'features.f0_iqr_hz' },
      { name: 'zcr_mean', type: 'float', source: 'features.zcr_mean', notes: 'Zero-crossing rate (spectral proxy).' },
      { name: 'zcr_sd', type: 'float', source: 'features.zcr_sd' },
    ],
  },
  {
    file: 'alliance_ratings.csv',
    description:
      'Per-session linguistic working-alliance markers (ai-therapist-173, migration 134): an automated judge rates each finished session on Task, Bond and Goal (Bordin 1979) from the REDACTED transcript. Numbers only; the judge generates no text. A behavioural counterpart to the weekly WAI-SR subscales in surveys_scored.csv: join on (participant_id, study_week) after reducing each file to one row per participant and week (aggregate the rated, non-stale sessions of the week here; take the latest weekly response there; see study_week in surveys_scored.csv). Only ended sessions of enrolled participants are rated (not staff, sandbox or anonymous sessions, and none of a participant who had withdrawn when the job ran); a message waiting for leak review is not read. Not yet validated against the self-report (docs/alliance-markers-2026-11-26.md). Empty until system_config.alliance_markers is enabled or the backfill is run.',
    fetch: getAllianceRatingsExport,
    columns: [
      {
        name: 'participant_id',
        type: 'string',
        source: 'research_pseudonyms',
        notes:
          'Anonymous sessions are never rated; empty only when the account was deleted after the rating. A rating made before a participant withdrew stays (see participants.csv study_status).',
      },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'session_started_at', type: 'timestamp', source: 'therapy_sessions.created_at' },
      {
        name: 'study_week',
        type: 'int',
        source: 'derived: 1 + whole weeks from enrollment (earliest qualtrics_signups.registered_at) to session start',
        values: '1, 2, ...; empty when the participant has no enrollment record or the session precedes it',
        notes: 'Same definition as surveys_scored.csv study_week.',
      },
      {
        name: 'judge_version',
        type: 'string',
        source: 'session_alliance_ratings.judge_version',
        notes: 'Rubric version; scores are comparable only within a version.',
      },
      {
        name: 'status',
        type: 'string',
        source: 'session_alliance_ratings.status',
        values: 'rated, too_short, errored',
        notes:
          'too_short: under the length floor, no judge call, nothing rateable. errored: the judge gave no answer (unknown, not a low score). Kept so coverage is auditable.',
      },
      { name: 'model', type: 'string', source: 'session_alliance_ratings.model' },
      {
        name: 'task_rateable',
        type: 'bool',
        source: 'session_alliance_ratings.task_rateable',
        notes:
          'false = the transcript holds too little evidence for Task; the score columns are then empty. Not a low score.',
      },
      {
        name: 'task_p_rateable',
        type: 'float',
        source: 'session_alliance_ratings.task_p_rateable',
        values: '0-1',
        notes:
          'Judge probability that Task can be rated; rateable when >= 0.5. Empty for too_short rows (no judge call was made) and errored rows.',
      },
      {
        name: 'task_score',
        type: 'float',
        source: 'session_alliance_ratings.task_score',
        values: '1-5, higher = stronger',
        notes: 'Probability-weighted mean level. The value to correlate with weekly_alliance_task.',
      },
      {
        name: 'task_level',
        type: 'int',
        source: 'session_alliance_ratings.task_level',
        values: '1-5',
        notes: 'Most probable level.',
      },
      {
        name: 'task_confidence',
        type: 'float',
        source: 'session_alliance_ratings.task_confidence',
        values: '0-1',
        notes: 'Probability of the most probable level.',
      },
      {
        name: 'task_distribution',
        type: 'json',
        source: 'session_alliance_ratings.task_distribution',
        notes: 'JSON array: probability of each level, 1 to 5.',
      },
      {
        name: 'bond_rateable',
        type: 'bool',
        source: 'session_alliance_ratings.bond_rateable',
        notes:
          'false = the transcript holds too little evidence for Bond; the score columns are then empty. Not a low score.',
      },
      {
        name: 'bond_p_rateable',
        type: 'float',
        source: 'session_alliance_ratings.bond_p_rateable',
        values: '0-1',
        notes:
          'Judge probability that Bond can be rated; rateable when >= 0.5. Empty for too_short rows (no judge call was made) and errored rows.',
      },
      {
        name: 'bond_score',
        type: 'float',
        source: 'session_alliance_ratings.bond_score',
        values: '1-5, higher = stronger',
        notes: 'Probability-weighted mean level. The value to correlate with weekly_alliance_bond.',
      },
      {
        name: 'bond_level',
        type: 'int',
        source: 'session_alliance_ratings.bond_level',
        values: '1-5',
        notes: 'Most probable level.',
      },
      {
        name: 'bond_confidence',
        type: 'float',
        source: 'session_alliance_ratings.bond_confidence',
        values: '0-1',
        notes: 'Probability of the most probable level.',
      },
      {
        name: 'bond_distribution',
        type: 'json',
        source: 'session_alliance_ratings.bond_distribution',
        notes: 'JSON array: probability of each level, 1 to 5.',
      },
      {
        name: 'goal_rateable',
        type: 'bool',
        source: 'session_alliance_ratings.goal_rateable',
        notes:
          'false = the transcript holds too little evidence for Goal; the score columns are then empty. Not a low score.',
      },
      {
        name: 'goal_p_rateable',
        type: 'float',
        source: 'session_alliance_ratings.goal_p_rateable',
        values: '0-1',
        notes:
          'Judge probability that Goal can be rated; rateable when >= 0.5. Empty for too_short rows (no judge call was made) and errored rows.',
      },
      {
        name: 'goal_score',
        type: 'float',
        source: 'session_alliance_ratings.goal_score',
        values: '1-5, higher = stronger',
        notes: 'Probability-weighted mean level. The value to correlate with weekly_alliance_goal.',
      },
      {
        name: 'goal_level',
        type: 'int',
        source: 'session_alliance_ratings.goal_level',
        values: '1-5',
        notes: 'Most probable level.',
      },
      {
        name: 'goal_confidence',
        type: 'float',
        source: 'session_alliance_ratings.goal_confidence',
        values: '0-1',
        notes: 'Probability of the most probable level.',
      },
      {
        name: 'goal_distribution',
        type: 'json',
        source: 'session_alliance_ratings.goal_distribution',
        notes: 'JSON array: probability of each level, 1 to 5.',
      },
      {
        name: 'participant_turns',
        type: 'int',
        source: 'session_alliance_ratings.participant_turns',
        notes: 'Redacted participant turns the judge was given.',
      },
      { name: 'participant_words', type: 'int', source: 'session_alliance_ratings.participant_words' },
      {
        name: 'transcript_truncated',
        type: 'bool',
        source: 'session_alliance_ratings.transcript_truncated',
        notes: 'true when the session exceeded the transcript budget and only its opening and close were rated.',
      },
      {
        name: 'stale',
        type: 'bool',
        source:
          'derived: session_alliance_ratings.transcript_fingerprint differs from the session transcript at export time',
        notes:
          'true when the session transcript the judge may read has changed since this rating (a late message was redacted, a message was re-redacted or corrected, a leak review released or withheld a message) and the session has not been rated again yet. Exclude stale rows, or re-run the backfill and export again.',
      },
      {
        name: 'rated_at',
        type: 'timestamp',
        source: 'session_alliance_ratings.rated_at',
        notes: 'Only ratings made by as_of are exported.',
      },
    ],
  },
  {
    file: 'session_features.csv',
    description:
      'Structured per-session features (ai-therapist-172, migration 135): an automated judge codes each finished session, from the REDACTED transcript, on a fixed codebook of variables (topics, coping strategies, help-seeking, between-session follow-through, rupture and repair, reported change). Probabilities, booleans and codebook option names only; the judge generates no text. Meant as per-week covariates: reduce to one row per participant and study_week (for a yes/no variable, "present in any coded, non-stale session of the week" or the mean of its _p column) and join to surveys_scored.csv on (participant_id, study_week). Only ended sessions of enrolled participants are coded (not staff, sandbox or anonymous sessions, and none of a participant who had withdrawn when the job ran); a message waiting for leak review is not read. An EMPTY cell is never "absent": it is uncertain, unknown, not coded (too_short, errored) or a variable the row predates. Agreement with intended labels on invented transcripts, and the variables that performed badly, are in docs/session-features-2026-11-27.md; not validated against human coders on participant data. Empty until system_config.session_features is enabled or the backfill is run.',
    fetch: getSessionFeaturesExport,
    columns: [
      {
        name: 'participant_id',
        type: 'string',
        source: 'research_pseudonyms',
        notes:
          'Anonymous sessions are never coded; empty only when the account was deleted afterwards. A row stored before a participant withdrew stays (see participants.csv study_status).',
      },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'session_started_at', type: 'timestamp', source: 'therapy_sessions.created_at' },
      {
        name: 'study_week',
        type: 'int',
        source: 'derived: 1 + whole weeks from enrollment (earliest qualtrics_signups.registered_at) to session start',
        values: '1, 2, ...; empty when the participant has no enrollment record or the session precedes it',
        notes: 'Same definition as surveys_scored.csv and alliance_ratings.csv study_week.',
      },
      {
        name: 'feature_set_version',
        type: 'string',
        source: 'session_features.feature_set_version',
        notes:
          'Codebook version; values are comparable only within a version. The variable columns below are the current codebook: a row stored under an older version has empty cells for variables it does not hold.',
      },
      {
        name: 'status',
        type: 'string',
        source: 'session_features.status',
        values: 'extracted, too_short, errored',
        notes:
          'too_short: under the length floor, no judge call, every variable empty. errored: the judge gave no answer, every variable empty (unknown, not absent). Kept so coverage is auditable.',
      },
      { name: 'model', type: 'string', source: 'session_features.model' },
      ...SESSION_FEATURES.flatMap(sessionFeatureColumns),
      {
        name: 'unknown_count',
        type: 'int',
        source: 'session_features.unknown_count',
        notes:
          'Variables of this row the judge refused or answered unusably (both their columns are empty). Empty unless status is extracted.',
      },
      {
        name: 'participant_turns',
        type: 'int',
        source: 'session_features.participant_turns',
        notes: 'Redacted participant turns the judge was given.',
      },
      { name: 'participant_words', type: 'int', source: 'session_features.participant_words' },
      {
        name: 'transcript_truncated',
        type: 'bool',
        source: 'session_features.transcript_truncated',
        notes: 'true when the session exceeded the transcript budget and only its opening and close were coded.',
      },
      {
        name: 'stale',
        type: 'bool',
        source: 'derived: session_features.transcript_fingerprint differs from the session transcript at export time',
        notes:
          'true when the session transcript the judge may read has changed since this row was computed (a late message was redacted, a message was re-redacted or corrected, a leak review released or withheld a message) and the session has not been coded again yet. Exclude stale rows, or re-run the backfill and export again.',
      },
      {
        name: 'messages_withheld',
        type: 'int',
        source: 'derived: messages of the session awaiting leak review at export time',
        notes:
          "the number of this session's participant and assistant messages that the judge may not read at export time because their redaction leak check awaits review. While it is above 0 the row was computed without them and is NOT marked stale: a variable evidenced only in a withheld message is coded absent until the review releases it and the session is coded again. Treat rows with a value above 0 as incomplete.",
      },
      {
        name: 'extracted_at',
        type: 'timestamp',
        source: 'session_features.extracted_at',
        notes: 'Only rows computed by as_of are exported.',
      },
    ],
  },
  // Per-session version record + the prompt wording it names (PRD R1,
  // migration 140): services/sessionConfigExport.ts.
  ...SESSION_CONFIG_FILES,
];

/** The two export columns of one codebook variable, documented from the
 *  codebook entry itself (services/sessionFeatures.ts). */
function sessionFeatureColumns(feature: SessionFeature): DatasetColumn[] {
  const group = FEATURE_GROUP_TITLES[feature.group];
  const caution = FEATURE_CAUTIONS[feature.name];
  const text =
    `[${group}] ${feature.definition} Counts: ${feature.include} Does not count: ${feature.exclude}` +
    (caution ? ` CAUTION, weak variable: ${caution}` : '');
  if (feature.type === 'predicate') {
    return [
      {
        name: feature.name,
        type: 'bool',
        source: `session_features.features->'${feature.name}'->'present'`,
        values: `true (p >= ${PRESENT_MIN_P}), false (p <= ${ABSENT_MAX_P}), empty = uncertain or unknown`,
        notes: text,
      },
      {
        name: `${feature.name}_p`,
        type: 'float',
        source: `session_features.features->'${feature.name}'->'p'`,
        values: '0-1',
        notes: `Judge probability that ${feature.name} is present. Empty when the judge gave no usable answer.`,
      },
    ];
  }
  return [
    {
      name: feature.name,
      type: 'string',
      source: `session_features.features->'${feature.name}'->'value'`,
      values: `${feature.choices.map((c) => c.value).join(', ')}; empty = uncertain (no option reached ${CHOICE_MIN_P}) or unknown`,
      notes: `${text} Options: ${feature.choices.map((c) => `${c.value} = ${c.description}`).join(' ')}`,
    },
    {
      name: `${feature.name}_confidence`,
      type: 'float',
      source: `session_features.features->'${feature.name}'->'confidence'`,
      values: '0-1',
      notes: `Probability of the most probable option of ${feature.name}. Empty when the judge gave no usable answer.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Registry — opt-in transcript artifact (redacted text only).
// ---------------------------------------------------------------------------
export const TRANSCRIPT_FILES: DatasetFileSpec[] = [
  {
    file: 'transcripts.csv',
    description:
      'REDACTED turn text only (content_redacted). Original content is NEVER exported. Rows pending redaction export empty text with redaction_pending=true.',
    fetch: (asOf, orgId) => (isOrgScoped(orgId) ? getTranscriptsExport(asOf, { orgId }) : getTranscriptsExport(asOf)),
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'turn_index', type: 'int', source: 'ROW_NUMBER() per session by created_at' },
      { name: 'role', type: 'string', source: 'messages.role', values: 'user, assistant' },
      { name: 'message_type', type: 'string', source: 'messages.message_type' },
      {
        name: 'content_redacted',
        type: 'string',
        source: 'messages.content_redacted',
        notes: 'Redacted text only; empty when redaction has not run.',
      },
      { name: 'redaction_pending', type: 'bool', source: 'messages.content_redacted IS NULL' },
      {
        name: 'unverified_speech',
        type: 'bool',
        source: "messages.metadata->>'unverified_speech'",
        notes:
          'True for a participant voice turn the voice vendor transcribed while the microphone was muted: nobody said it. The row is kept so turn_index stays stable; leave it out of any analysis of what participants said. Only marked from 2026-11-27 on.',
      },
      { name: 'created_at', type: 'timestamp', source: 'messages.created_at' },
    ],
  },
  {
    file: 'feedback_comments.csv',
    description:
      'WARNING: participant-authored free text, exported verbatim (no content_redacted equivalent exists for feedback comments). Handle as identifiable data.',
    fetch: (asOf, orgId) =>
      isOrgScoped(orgId) ? getFeedbackCommentsExport(asOf, { orgId }) : getFeedbackCommentsExport(asOf),
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'comments', type: 'string', source: 'session_feedback.comments', notes: 'Verbatim participant text.' },
      { name: 'submitted_at', type: 'timestamp', source: 'session_feedback.created_at' },
    ],
  },
];

// The same two files when the researcher redaction gate is on (harness PRD
// R3, system_config.researcher_redaction_gate): text only where redaction
// succeeded and was checked, and a marker column saying why every other row
// has none. A separate registry, so the files and codebook of an export made
// with the gate off are exactly what they were.
export const GATED_TRANSCRIPT_FILES: DatasetFileSpec[] = [
  {
    file: 'transcripts.csv',
    description:
      'REDACTED AND VERIFIED turn text only. Original content is NEVER exported. A row carries text only when redaction succeeded AND the leak check ran on that text and did not flag it, or a researcher reviewed it in Redaction Review. Every other row is exported with empty text and the reason in redaction_hold, so turn_index stays stable and a missing text is never mistaken for an empty turn.',
    fetch: (asOf, orgId) =>
      getTranscriptsExport(asOf, isOrgScoped(orgId) ? { verifiedOnly: true, orgId } : { verifiedOnly: true }),
    columns: [
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'turn_index', type: 'int', source: 'ROW_NUMBER() per session by created_at' },
      { name: 'role', type: 'string', source: 'messages.role', values: 'user, assistant' },
      { name: 'message_type', type: 'string', source: 'messages.message_type' },
      {
        name: 'content_redacted',
        type: 'string',
        source: 'messages.content_redacted, only when verified (db/redactionVerifiedSql.ts)',
        notes: 'Empty when redaction_hold is set. An empty cell with an empty redaction_hold is a turn with no text.',
      },
      { name: 'redaction_pending', type: 'bool', source: 'messages.content_redacted IS NULL' },
      {
        name: 'redaction_hold',
        type: 'string',
        source: 'db/redactionVerifiedSql.ts redactionHoldReasonSql',
        values: REDACTION_HOLD_REASONS.join(', '),
        notes:
          'Why the text of this row is withheld; empty when the text is exported. redaction_failed: redaction was attempted and failed or was rejected. redaction_pending: not redacted yet. leak_check_pending: redacted, but the leak check has not run on this text (never checked, or edited since its last check). leak_check_errored: the check could not run. leak_flagged: the check says an identifier may remain and nobody has reviewed it. legacy_unverified: text stored in the redacted column without redaction or a check. not_redacted: a notable-moment note with no redacted copy (only where such rows are exported). Unknown is never exported as clean.',
      },
      {
        name: 'unverified_speech',
        type: 'bool',
        source: "messages.metadata->>'unverified_speech'",
        notes:
          'True for a participant voice turn the voice vendor transcribed while the microphone was muted: nobody said it. The row is kept so turn_index stays stable; leave it out of any analysis of what participants said. Only marked from 2026-11-27 on.',
      },
      { name: 'created_at', type: 'timestamp', source: 'messages.created_at' },
    ],
  },
  {
    file: 'feedback_comments.csv',
    description:
      'Participant feedback comments, WITHHELD: a comment is participant-authored free text with no redacted copy and no leak check, so under the researcher redaction gate its text is not exported. One row per comment that exists, so the file says which sessions have one.',
    fetch: (asOf, orgId) =>
      getFeedbackCommentsExport(asOf, isOrgScoped(orgId) ? { verifiedOnly: true, orgId } : { verifiedOnly: true }),
    columns: [
      { name: 'participant_id', type: 'string', source: 'research_pseudonyms', notes: 'Empty for anonymous sessions.' },
      { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms' },
      { name: 'comments', type: 'string', source: 'withheld', notes: 'Always empty in this export.' },
      {
        name: 'comments_withheld',
        type: 'string',
        source: 'constant',
        values: RAW_DERIVED_WITHHELD_REASON,
        notes: 'Why the comment text is not here: it was never redacted. The comment exists in the study database.',
      },
      { name: 'submitted_at', type: 'timestamp', source: 'session_feedback.created_at' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Codebook renderer — driven by the SAME registry that builds the CSVs.
// ---------------------------------------------------------------------------
function renderFileSection(spec: DatasetFileSpec, rowCount: number): string {
  const lines: string[] = [];
  lines.push(`## ${spec.file}`);
  lines.push('');
  lines.push(spec.description);
  lines.push('');
  lines.push(`Rows: ${rowCount}`);
  lines.push('');
  lines.push('| column | type | source | values | notes |');
  lines.push('|---|---|---|---|---|');
  for (const c of spec.columns) {
    lines.push(`| ${c.name} | ${c.type} | ${c.source} | ${c.values ?? ''} | ${c.notes ?? ''} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderCodebook(
  title: string,
  specs: DatasetFileSpec[],
  rowCounts: Record<string, number>,
  meta: { asOf: string; generatedAt: string; gitSha: string; orgId?: number | null },
  extraNotes: string[],
): string {
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`- generated_at: ${meta.generatedAt}`);
  lines.push(`- as_of (inclusion cutoff, created_at <= as_of): ${meta.asOf}`);
  lines.push(`- git_sha: ${meta.gitSha}`);
  // Only on an organisation-scoped export: the unscoped (operator CLI)
  // codebook is byte-for-byte what it was.
  if (isOrgScoped(meta.orgId)) {
    lines.push(
      `- organisation scope: organization_id ${meta.orgId} only. Every file holds only rows of participants in that organisation (filtered in the database); sessions with no account (anonymous) are included only for the irb-study organisation. Pseudonyms are numbered across the whole study, so gaps in P### / S#### are other organisations' rows, not missing data.`,
    );
  }
  lines.push('');
  lines.push('## Provenance & de-identification');
  lines.push('');
  lines.push('- Pseudonyms (participant_id P###, session_pseudo_id S####) come from a mapping table');
  lines.push('  (research_pseudonyms) that is NEVER included in any export. Re-identification requires');
  lines.push('  database access. Pseudonyms are assigned once and are stable across exports.');
  lines.push('- Demo traffic is excluded everywhere (therapy_sessions.is_demo IS NOT TRUE; demo-role users omitted).');
  lines.push('- Sandbox data is excluded everywhere: sandbox-owned sessions carry is_demo=TRUE, and users.is_sandbox');
  lines.push('  / sandbox organizations are additionally filtered from user enumeration and pseudonym assignment.');
  lines.push('- Anonymous participants (user_id IS NULL) cannot be linked across sessions: the att_pid');
  lines.push('  browser cookie is deliberately not persisted server-side. Screener deltas and');
  lines.push('  sessions-per-participant therefore under-count anonymous traffic.');
  lines.push(
    '- All timestamps are ISO-8601 UTC. Given the same as_of and unchanged source rows, every CSV is byte-identical across runs.',
  );
  lines.push('');
  lines.push('## Screening instruments (PHQ-2 / GAD-2)');
  lines.push('');
  lines.push('PHQ-2 and GAD-2 are brief, public-domain SCREENERS (Kroenke, Spitzer, Williams), NOT diagnoses.');
  for (const key of Object.keys(SCALES)) {
    const s = SCALES[key];
    lines.push(
      `- ${s.name}: ${s.items.length} items, each 0-3 ("not at all" … "nearly every day"), score = item sum (0-${s.max_score}); screen-positive cutoff >= ${s.cutoff}.`,
    );
  }
  lines.push('');
  for (const note of extraNotes) {
    lines.push(note);
    lines.push('');
  }
  lines.push('---');
  lines.push('');
  for (const spec of specs) {
    lines.push(renderFileSection(spec, rowCounts[spec.file] ?? 0));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Build the in-memory dataset (CSVs + codebook). Assigns pseudonyms first.
// ---------------------------------------------------------------------------
export function buildDataset(asOf: string, opts: BuildOptions = {}): Promise<BuildResult> {
  // Whole-study reads (every message for the transcripts and the semantic
  // metrics): the long statement limit, not the pool's default (ai-therapist-366).
  return withLongQueries('dataset_export', () => buildDatasetUnbounded(asOf, opts));
}

async function buildDatasetUnbounded(asOf: string, opts: BuildOptions): Promise<BuildResult> {
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const sha = gitSha();

  // Global on purpose, also for a scoped export: it assigns permanent
  // pseudonyms and reads nothing into an artifact (see ensurePseudonyms).
  await ensurePseudonyms(asOf);

  const rowCounts: Record<string, number> = {};
  const main: BuiltFile[] = [];
  for (const spec of DATASET_FILES) {
    const rows = await scopedRead(spec.fetch, asOf, opts.orgId);
    rowCounts[spec.file] = rows.length;
    main.push({ name: spec.file, content: toCsv(spec.columns, rows) });
  }
  main.push({
    name: 'codebook.md',
    content: renderCodebook(
      'AI-Therapist de-identified research dataset',
      DATASET_FILES,
      rowCounts,
      { asOf, generatedAt, gitSha: sha, orgId: opts.orgId },
      [
        '## Exclusions',
        '',
        'These fields are intentionally NOT exported (they are LLM-generated from, or quote, content):',
        'session_name, checkin topic/goal, session_goal, instructions, recording_object_key, usernames,',
        'message content, eval rationales/overall_comments, crisis notes/risk_factors/intervention JSON,',
        'and the research_pseudonyms mapping itself.',
      ],
    ),
  });

  let transcripts: BuiltFile[] | null = null;
  if (opts.includeTranscripts) {
    transcripts = [];
    const transcriptFiles = opts.verifiedOnly ? GATED_TRANSCRIPT_FILES : TRANSCRIPT_FILES;
    for (const spec of transcriptFiles) {
      const rows = await scopedRead(spec.fetch, asOf, opts.orgId);
      rowCounts[spec.file] = rows.length;
      transcripts.push({ name: spec.file, content: toCsv(spec.columns, rows) });
    }
    transcripts.push({
      name: 'codebook.md',
      content: renderCodebook(
        'AI-Therapist OPT-IN transcript artifact',
        transcriptFiles,
        rowCounts,
        { asOf, generatedAt, gitSha: sha, orgId: opts.orgId },
        opts.verifiedOnly
          ? [
              '## Redaction gate',
              '',
              'This export was made with the researcher redaction gate ON. transcripts.csv carries text only',
              'where redaction succeeded and was checked; every other row has empty text and a reason in',
              'redaction_hold. feedback_comments.csv carries no comment text at all (comments are never',
              'redacted): each row says a comment exists and why its text is withheld.',
            ]
          : [
              '## Sensitivity warning',
              '',
              'transcripts.csv contains REDACTED text only (content_redacted). feedback_comments.csv contains',
              'VERBATIM participant free text with no redaction applied — treat it as identifiable data and',
              'store/share accordingly.',
            ],
      ),
    });
  }

  return { asOf, generatedAt, gitSha: sha, main, transcripts, rowCounts };
}

// ---------------------------------------------------------------------------
// Zip helpers. A fixed entry date (derived from as_of) keeps the archive
// byte-stable for a given as_of + content.
// ---------------------------------------------------------------------------
function archiveDate(asOf: string): Date {
  const d = new Date(asOf);
  return isNaN(d.getTime()) ? new Date(0) : d;
}

/**
 * Stream a zip of the built dataset to `out`. Main bundle at the archive root;
 * the opt-in transcript files (when present) nested under transcripts-<asOf>/.
 * Resolves when the archive has been fully written.
 */
export function streamDatasetZip(result: BuildResult, out: Writable): Promise<void> {
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const date = archiveDate(result.asOf);
  const done = new Promise<void>((resolve, reject) => {
    archive.on('error', reject);
    out.on('close', () => resolve());
    out.on('finish', () => resolve());
  });
  archive.pipe(out);
  for (const f of result.main) {
    archive.append(f.content, { name: f.name, date });
  }
  if (result.transcripts) {
    const folder = `transcripts-${result.asOf.slice(0, 10)}`;
    for (const f of result.transcripts) {
      archive.append(f.content, { name: `${folder}/${f.name}`, date });
    }
  }
  // finalize() also rejects on failure; the same error reaches the 'error'
  // listener above, so swallow it here rather than leave it unhandled.
  archive.finalize().catch(() => undefined);
  return done;
}
