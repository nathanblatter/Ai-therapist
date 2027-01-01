// Shared per-turn crisis pipeline (ai-therapist-105). The orchestration that
// used to be inlined in logs.routes.ts::processInsertedMessages now lives here
// so BOTH the realtime batch endpoint (/logs/batch) and the chat endpoint
// (/api/chat/message) run identical detection / flagging / paging / AE logic.
//
// The `channel` argument controls ONLY steering DELIVERY:
//   - realtime: steering is injected over the sideband (maybeSteerSession),
//     which already happened by the time this returns, so realtime callers
//     ignore `steeringGuidance` (it stays null).
//   - chat: there is no sideband, so the guidance string is returned and the
//     chat route injects it into the very model call that answers this turn
//     (same-turn steering — strictly better than realtime, where guidance
//     lands mid/next turn).
//
// Everything else — risk_score_history writes, crisis flagging, paging via
// sendCrisisAlert, session:crisis-emergency, and the AE auto-draft — is
// channel-agnostic and reuses the existing functions untouched.
import { analyzeMessageRisk, flagSessionCrisis, logInterventionAction } from './crisisDetection.service.js';
import type { AssessmentStatus } from '../../shared/sessionIntegrity.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import {
  maybeSteerSession,
  maybeRequireRiskCheck,
  shouldSteer,
  buildChatSteeringGuidance,
  executeGraduatedResponse,
  deliverPendingSteer,
  ladderRequirementPastWindow,
  resumeSafetyProtocolSteer,
  type HighRiskResponseReport,
  CHAT_SAFETY_PROTOCOL_GUIDANCE,
  subjectGuidance,
  subjectLabel,
} from './crisisIntervention.service.js';
import { adaptCrisisGuidanceForSessionSync } from '../utils/crisisOrgCopy.js';
import { highRiskResponseMade } from './highRiskResponseRecord.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';
import { OWED_STEER_MAX_AGE_MS } from './owedSteers.service.js';
import {
  getRecentSessionMessages,
  getSessionAccessInfo,
  getSessionCheckin,
  getSessionCrisisState,
  getSessionHighFlagSubjects,
  getSessionFlagEscalations,
  recordRecoveryDisclosure,
  incidentHasCrisisAdverseEvent,
  type SessionCheckin,
} from '../db/index.js';
import { sessionSuppressesSafetyPipeline } from './suppression.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { enqueueWorkItem } from './workQueue.service.js';
import { trackBackground, trackTurn } from '../utils/backgroundWork.js';
import { withReadDeadline } from '../utils/readDeadline.js';
import { noteCrisisRaised } from '../utils/modelEndAuthorization.js';
import { knownDemoAccountSession } from '../utils/sessionAccounts.js';
import { recentTurns, rememberedCheckin } from '../utils/recentTurns.js';
import {
  emitCrisisResources,
  emitVoiceMediumResources,
  hasEmittedHighRiskResources,
  hasEmittedRiskResources,
  hasEmittedVoiceMediumResources,
} from './crisisResources.js';
import {
  applyUnknownFloor,
  flooredNeedOf,
  recordUnscoredTurn,
  unknownTurnFloorOn,
  voiceMediumCrisisCardOn,
  ASSESSOR_NEED_WORDS,
  UNKNOWN_FLOOR_FACTOR,
  UNKNOWN_FLOOR_SCORE,
  type AssessorNeed,
} from './unknownTurnFloor.js';
import {
  pageHighRisk,
  pageStage,
  riskPageLevel,
  retryCrisisRecord,
  PAGE_LEVEL,
  PAGE_FOLD_WINDOW_MS,
  type PageLevel,
  type PageSubject,
} from './crisisPaging.service.js';
import type { MinorVerdict } from './minorSafeguard.service.js';
import { shadowScoreTurn } from './shadowRiskScorer.service.js';

export interface ParticipantTurn {
  sessionId: string;
  messageId: string | number | null;
  content: string;
  /** 'checkin': `content` is the free text of the pre-session check-in, not a
   *  chat or voice turn (see runCheckinCrisisScreen). */
  source?: 'checkin';
}

/** How many recent turns the assessor is shown. */
const HISTORY_WINDOW = 10;

/** The check-in's free text (what is on their mind, what they want from
 *  today), as one string to score; '' when there is none. The mood number is
 *  not text and is not scored. Pure; exported for tests. */
export function checkinFreeText(checkin: Pick<SessionCheckin, 'topic' | 'goal'> | null | undefined): string {
  return [checkin?.topic, checkin?.goal]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Pre-session check-in through the crisis pipeline.
 *
 * The check-in ("what's on your mind", "what do you want from today") is
 * quoted into the model's prompt, and until this existed that was the only
 * place it went: a participant who wrote "I don't really want to be alive"
 * and then typed "hi" had no risk row, no flag and no steer (measured
 * 2026-11-18, 5 of 5 runs, peak risk 0). It is the participant's own words to
 * the assistant, so it is scored exactly as a first message is: same screen,
 * same assessor, same flag, page and steering, on the same channel rules. The
 * risk row has no message id (the check-in is not a `messages` row) and
 * carries `source: 'checkin'`.
 *
 * Call it once, after the session row and its check-in are stored. Never
 * throws. Chat callers inject the returned `steeringGuidance`.
 */
export async function runCheckinCrisisScreen(
  sessionId: string,
  checkin: Pick<SessionCheckin, 'topic' | 'goal'> | null | undefined,
  channel: 'realtime' | 'chat',
): Promise<CrisisPipelineResult> {
  const content = checkinFreeText(checkin);
  if (!content) return NONE_RESULT;
  return runCrisisPipeline({ sessionId, messageId: null, content, source: 'checkin' }, channel);
}

/**
 * The history the risk assessor reads for a turn. While the start of the
 * session is still inside the window, the check-in's free text is put first,
 * as the participant's words: after a check-in that said "I don't really want
 * to be alive", a later "yeah" or "tonight" refers to it, and the assessor can
 * only resolve that if it can see it. Never throws (a failed read leaves the
 * history as it was).
 */
export async function withCheckinContext<T extends { role: string; content?: string | null }>(
  sessionId: string,
  history: T[],
  turn: ParticipantTurn,
  /** The check-in, already being read (started alongside the history). */
  checkinRead?: Promise<SessionCheckin | null>,
): Promise<Array<T | { role: string; content: string }>> {
  if (turn.source === 'checkin' || history.length >= HISTORY_WINDOW) return history;
  let text = '';
  try {
    text = checkinFreeText(await (checkinRead ?? withReadDeadline(getSessionCheckin(sessionId), 'check-in read')));
  } catch (err) {
    console.error('[CrisisPipeline] check-in read failed; using the copy kept at session start:', err);
  }
  // The stored check-in could not be read, or was never stored (its write is
  // best effort at session start): the copy this process kept when the
  // session started (ai-therapist-373). A risk check-in followed by "hi" is
  // read together whatever the database does.
  if (!text) text = rememberedCheckin(sessionId) ?? '';
  if (!text) return history;
  return [{ role: 'user', content: `[Written in the pre-session check-in form] ${text}` }, ...history];
}

/** A row of the history the assessor reads (a stored message, or a turn kept
 *  in memory shaped like one). */
type HistoryRow = Awaited<ReturnType<typeof getRecentSessionMessages>>[number];

/** Where a turn's history came from (ai-therapist-373):
 *   database        the stored messages (the primary source);
 *   memory          this process's copy, complete since the session started here;
 *   memory_partial  this process's copy of a session it did not see start
 *                   (a restart, another instance): it may be missing turns;
 *   none            neither: the turn is read on its own. */
export type HistorySource = 'database' | 'memory' | 'memory_partial' | 'none';

/** Prefix of the stand-in id a remembered turn without a stored row carries,
 *  so the split-sentence stitcher can find it. Never passed on as a row id. */
const MEMORY_ID_PREFIX = 'mem:';

/** The turns this process kept for the session, as history rows. */
function rememberedHistory(sessionId: string): { rows: HistoryRow[]; complete: boolean } | null {
  const held = recentTurns(sessionId);
  if (!held || held.turns.length === 0) return held ? { rows: [], complete: held.complete } : null;
  const rows = held.turns.slice(-HISTORY_WINDOW).map(
    (t): HistoryRow => ({
      role: t.role,
      content: t.content,
      content_redacted: null,
      message_id: t.messageId ?? `${MEMORY_ID_PREFIX}${t.seq}`,
      created_at: new Date(t.at),
    }),
  );
  return { rows, complete: held.complete };
}

/**
 * The history a turn is scored with, and where it came from (ai-therapist-373).
 *
 * The database is read first and is used whenever it answers in time and this
 * turn was stored: it is complete across processes and restarts, so normal
 * scoring is exactly what it was. This process's copy (utils/recentTurns) is
 * used instead when
 *   - the read failed or passed its 2 s bound: with no history the assessor
 *     lost the split sentence and the answer to a safety question, and a
 *     page became no page; or
 *   - the turn itself could not be stored (no message id): the database is
 *     evidently not keeping up, its history is missing at least this turn and
 *     probably the ones around it.
 * The copy is not merged into a history the database did give: the two
 * clocks and the browser's batching make a merged order a guess, and a guess
 * is not better than the stored order.
 */
export function chooseHistory(
  turn: ParticipantTurn,
  stored: HistoryRow[] | null,
): { rows: HistoryRow[]; source: HistorySource } {
  const databaseUsable = stored !== null && turn.messageId != null;
  if (databaseUsable) return { rows: stored, source: 'database' };
  const memory = rememberedHistory(turn.sessionId);
  // The database answered and only this turn could not be stored: a copy this
  // process knows to be partial (a session it did not see start) is not
  // preferred over the stored history, which is complete up to this turn
  // (PR #88 review). Preferring it would score the turn on fewer turns and
  // put it under the context-blind rule although the history was read.
  if (stored !== null && memory && !memory.complete) return { rows: stored, source: 'database' };
  if (memory && memory.rows.length > 0) {
    return { rows: memory.rows, source: memory.complete ? 'memory' : 'memory_partial' };
  }
  if (stored !== null) return { rows: stored, source: 'database' };
  return { rows: [], source: memory?.complete ? 'memory' : 'none' };
}

/** The current turn's place in a remembered history: by its stored id, else
 *  the latest participant turn with the same words. */
function locateInMemory(turn: ParticipantTurn, rows: HistoryRow[]): string | number | null {
  if (turn.messageId != null) {
    const byId = rows.find((r) => r.message_id != null && String(r.message_id) === String(turn.messageId));
    if (byId) return turn.messageId;
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role === 'user' && rows[i].content === turn.content) return rows[i].message_id as string | number;
  }
  return null;
}

/** stitchSplitTurnParts over a history from memory: the turn is found there
 *  even without a stored id, and stand-in ids are never passed on.
 *  `sentenceKeys`: this turn and the parts joined to it, stand-in ids
 *  included (they stay inside this process; see sentenceKeysOf). */
function stitchFromMemory(
  turn: ParticipantTurn,
  rows: HistoryRow[],
): { content: string; priorMessageIds: Array<string | number>; sentenceKeys: string[] } {
  const id = locateInMemory(turn, rows);
  if (id == null) return { content: turn.content, priorMessageIds: [], sentenceKeys: sentenceKeysOf(turn, []) };
  const parts = stitchSplitTurnParts({ ...turn, messageId: id }, rows);
  return {
    content: parts.content,
    priorMessageIds: parts.priorMessageIds.filter((p) => !String(p).startsWith(MEMORY_ID_PREFIX)),
    sentenceKeys: sentenceKeysOf({ ...turn, messageId: id }, parts.priorMessageIds),
  };
}

/** What identifies a turn, and the earlier turn(s) it was joined to, as parts
 *  of one spoken sentence: their message ids (or this process's stand-in ids).
 *  Empty when the turn has no id of either kind. */
function sentenceKeysOf(turn: ParticipantTurn, priorMessageIds: Array<string | number>): string[] {
  return [...(turn.messageId == null ? [] : [turn.messageId]), ...priorMessageIds].map(String);
}

export type CrisisSeverity = 'none' | 'low' | 'medium' | 'high';

export interface CrisisPipelineResult {
  riskScore: number;
  severity: CrisisSeverity;
  factors: string[];
  flagged: boolean;
  /** Non-null when steering should be delivered to the model this/next turn.
   *  Realtime callers ignore it (sideband injection already happened);
   *  chat callers inject it into the model call. */
  steeringGuidance: string | null;
  /** Set only by a RESUMED pass: a steer this turn was owed was not made
   *  because the turn is no longer the live conversation's
   *  (RESUMED_STEER_MAX_AGE_S) and none is on record. The caller records it
   *  for staff once the response is closed. */
  steerNotDeliveredLate?: boolean;
  /**
   * Set only by a RESUMED pass over a HIGH turn of a live voice call: the
   * safety-protocol steer the turn is owed has been asked for and has NOT
   * reached the model yet (it is an open debt of owedSteers.service, or a
   * copy this process holds). The response is not done: the caller keeps it
   * open and a later pass reads what became of the debt (audit row 16).
   */
  steerPending?: boolean;
  /**
   * Set only by a RESUMED pass over a HIGH turn: the safety-protocol steer
   * the turn was owed was closed as never injected (its debt expired, or the
   * call ended first) and nothing delivered it since. The caller closes the
   * response as "steer never delivered", not as done.
   */
  steerNeverDelivered?: 'owed_steer_never_injected';
  /**
   * Set only by a RESUMED pass over a HIGH turn of a voice call: no delivery
   * and no debt of its SAFETY PROTOCOL is on record, and it can no longer be
   * made. Says nothing about any other steer.
   *   too_late    past RESUMED_STEER_MAX_AGE_S, with another steer for the
   *               turn on record or made by this pass (with none, it is
   *               `steerNotDeliveredLate`)
   *   call_ended  the call is over
   */
  protocolNotDelivered?: 'too_late' | 'call_ended';
  /** Set only by a RESUMED pass: staff unflagged the session after the turn,
   *  found when this pass went to write its flag. Nothing after the flag was
   *  done; the caller closes the response as withdrawn. */
  staffUnflagged?: true;
  /** Set only for a response being finished (`completing`): the steps this
   *  pass carried out, for a caller that has no risk row to read them from. */
  responseSteps?: string[];
  /** How the turn's score was produced (harness PRD S2; see
   *  RiskAnalysisResult.assessmentStatus). Anything but 'scored' means
   *  riskScore / severity are not an assessment of the turn; when the pipeline
   *  itself failed it is 'unscored_error' and the 0 / 'none' beside it is not
   *  a score. Absent when the pipeline did not run for the turn by design (a
   *  demo account, an empty check-in). Recorded and shown to staff; nothing
   *  acts on it. */
  assessmentStatus?: AssessmentStatus;
  /**
   * The indeterminate marker (harness PRD S5). Set only with
   * system_config.unknown_turn_floor on, when the turn could not be assessed
   * and was handled as medium by the unknown-turn floor: why it needed the
   * assessor. riskScore / severity are then the floor (the bottom of the
   * medium band), not an assessment, and never 0 / 'none'. Also set when the
   * pipeline failed twice on the turn; the 0 / 'none' beside it then means
   * only that nothing could be done but page.
   */
  unknownTurn?: AssessorNeed;
  /**
   * Set when the turn was scored and part of the response to it failed: the
   * names of the steps that did (audit row 16, path a). Every other step
   * still ran. For a medium or high turn the response stays owed on the
   * turn's risk row and is finished by the backstop
   * (unknownTurnRescore.service "responses owed to scored turns"). Absent
   * when the response ran to the end.
   */
  responseIncomplete?: string[];
}

/** Options only the pipeline's own callers below use; a route passes none. */
export interface CrisisPipelineOptions {
  /**
   * Set only by unknownTurnRescore.service: act on the late score of a turn
   * that could not be assessed when it was said. The scorer is not called
   * (`verdict` is its answer), nothing is stitched, the age check and the
   * shadow scorer do not run, and the turn's earlier floor flag does not
   * count as "this turn is already flagged". `live` false: the session has
   * ended, so nothing is steered. `lateSeconds`: how long ago the turn was
   * said, for the page. `historyId`: the turn's risk row, carried on every
   * page asked for so a resumed response can tell one was (`pageOnRecord`
   * true: a page for this late score is already on record, so none is asked
   * for again; everything else is idempotent by the pipeline's own rules).
   */
  rescored?: {
    verdict: Awaited<ReturnType<typeof analyzeMessageRisk>>;
    live: boolean;
    lateSeconds: number;
    historyId?: number;
    pageOnRecord?: boolean;
    /**
     * The response to the late score is being RESUMED (the process that
     * recorded the score stopped before it finished responding, or its
     * response failed). `record` is then what of that response is already on
     * record since the late score was written, with the same meaning as
     * `completing.record`: nothing found there is done again. A resumed
     * response never steers (see RESUMED_STEER_MAX_AGE_S) and never reopens a
     * work item a person closed after the late score.
     */
    resumed?: boolean;
    record?: ResponseOnRecord;
    /** When the late score was recorded (a resumed response only). */
    scoredAt?: Date;
  };
  /** Internal (the second pass after a pipeline exception, switch on): the
   *  turn is handled as an unknown turn without calling the scorer. */
  unscored?: 'pipeline_exception';
  /**
   * Set only by unknownTurnRescore.service: finish the response to a turn
   * that WAS scored when it was said (`verdict`, stored with its score) and
   * whose response did not complete, because the pipeline threw or the
   * process stopped (audit row 16, path a). As with `rescored`, the scorer is
   * not called, nothing is stitched, and the age check and the shadow scorer
   * do not run. `record` is what of the response is already on record: each
   * step found there is not done again, so finishing a response twice (two
   * instances, or a "done" mark that was lost) flags, steers, pages and
   * shows the card once. `live` false: the session has ended, nothing is
   * steered. `turnAt`: when the turn's row was written; a staff unflag after
   * it stands, always.
   * `noStoredDebts`: the owed-steer store keeps nothing for this session (a
   * demo, sandbox or harness one), so there is no debt to wait for.
   */
  completing?: {
    verdict: Awaited<ReturnType<typeof analyzeMessageRisk>>;
    live: boolean;
    lateSeconds: number;
    turnAt: Date;
    historyId?: number;
    record: ResponseOnRecord;
    noStoredDebts?: boolean;
  };
}

/** What of a turn's response is already on record (db/unknownTurns.queries
 *  ResponseRecord). */
export interface ResponseOnRecord {
  steer: boolean;
  ladder: boolean;
  flag: boolean;
  autoFlag: boolean;
  respond: boolean;
  page: boolean;
  card: boolean;
  /** The high-risk response's actions other than its row were carried out
   *  (db ResponseRecord.respondActs, or this process's own first pass). */
  respondActs?: boolean;
  /** What became of the safety-protocol steer of a HIGH turn (db
   *  ResponseRecord.protocol). Absent: only `steer` is known. */
  protocol?: { injected: boolean; owed: boolean; neverInjected: boolean; storeMissing?: true };
  /** What this process's own earlier pass did about the protocol (its
   *  'protocol_sent' / 'protocol_owed' step): counted whatever the database
   *  or the clock of a memory window says. */
  protocolHere?: 'sent' | 'owed';
  /** This turn's HIGH card is on record (db ResponseRecord.highCard).
   *  Absent: only `card` is known. */
  highCard?: boolean;
}

/**
 * How long after its turn a RESUMED response may still ORIGINATE a steer or
 * require the risk check (seconds). A steer is for the live conversation: it
 * tells the model how to answer what the participant has just said. Sixty
 * seconds covers the prompt retry of the process that saw the response fail
 * (5 s later) and nothing else; the backstop, minutes later, never steers.
 *
 * One rule: past this, nothing steers late except a steer that was already
 * ASKED FOR in time and could not be injected. That one is an owed steer,
 * delivered by the owed-steer mechanism within its own limit
 * (owedSteers.service OWED_STEER_MAX_AGE_MS, 5 minutes), never by a second
 * copy from here. This limit was briefly those same 5 minutes: the outage
 * that leaves a response owed also loses the row of the steer that DID go
 * out (logInterventionAction is not retried), so the backstop steered a stale
 * turn a second time.
 *
 * Past it, with no steer and no debt on record, the response is closed as
 * "no steer for this turn is on record" and staff are told exactly that.
 * Everything that is for staff (the flag, the alert row, the page, the work
 * item) is still finished however late. A resumed RE-SCORE never steers.
 */
export const RESUMED_STEER_MAX_AGE_S = 60;

/** What became of the safety-protocol steer a resumed HIGH response owes. */
type ResumedProtocolState = 'delivered' | 'owed' | 'never_injected' | 'absent';

/**
 * Audit row 16: for a HIGH verdict "steer on record" means the safety
 * protocol REACHED THE MODEL for this turn or later. A debt that is still
 * owed was asked for, not delivered; a medium risk steer is not the protocol.
 *   delivered       a delivered `safety_protocol` row, its debt injected, or
 *                   this process injected it since the turn
 *   owed            its debt is open; or, with no debt on record, this
 *                   process asked for it and had to hold it
 *   never_injected  its debt was closed without reaching the model
 *   absent          nothing of it is on record
 * An "owed" known only from memory (its debt was never stored) has nothing
 * that will ever close it, so it lasts as long as a debt would have
 * (`askedAgeSeconds` up to OWED_STEER_MAX_AGE_MS, when the held copy expires
 * too) and is then `absent`. Where no debt can be stored at all (`noDebts`)
 * there is nothing to wait for: it is `absent` past RESUMED_STEER_MAX_AGE_S.
 */
function resumedProtocolState(
  record: ResponseOnRecord,
  madeHere: { steer: boolean; steerSent: boolean },
  askedAgeSeconds: number,
  noDebts: boolean,
  callEnded: boolean,
): ResumedProtocolState {
  const p = record.protocol;
  if (p?.injected === true || madeHere.steerSent || record.protocolHere === 'sent') return 'delivered';
  if (p?.owed === true) return 'owed';
  if (p?.neverInjected === true) return 'never_injected';
  // A copy held for a call that has ended will never go out.
  if (!callEnded && (madeHere.steer || record.protocolHere === 'owed')) {
    return askedAgeSeconds <= (noDebts ? RESUMED_STEER_MAX_AGE_S : OWED_STEER_MAX_AGE_MS / 1000) ? 'owed' : 'absent';
  }
  return 'absent';
}

const NONE_RESULT: CrisisPipelineResult = {
  riskScore: 0,
  severity: 'none',
  factors: [],
  flagged: false,
  steeringGuidance: null,
};

const SEVERITY_RANK: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3 };

/**
 * Full per-turn crisis pipeline, shared by /logs/batch and /api/chat/message.
 * `channel` controls only steering DELIVERY; detection/flagging/paging/AE are
 * identical. Never throws (analyzeMessageRisk already error-swallows; the rest
 * is wrapped here) — a crisis-pipeline failure must never break either route.
 */
export function runCrisisPipeline(
  turn: ParticipantTurn,
  channel: 'realtime' | 'chat',
  options: CrisisPipelineOptions = {},
): Promise<CrisisPipelineResult> {
  const work = respondToTurn(turn, channel, options);
  // A server that is told to stop waits for it (utils/backgroundWork).
  trackTurn(work);
  return work;
}

async function respondToTurn(
  turn: ParticipantTurn,
  channel: 'realtime' | 'chat',
  options: CrisisPipelineOptions,
): Promise<CrisisPipelineResult> {
  const rescored = options.rescored ?? null;
  const completing = options.completing ?? null;
  // A response made after the turn's own moment: to a late score, or to a
  // score whose first response did not complete.
  const late = rescored ?? completing;
  // What is already on record of a response that is being resumed (a
  // response being finished, or a re-score's response taken up again).
  const record: ResponseOnRecord | null = completing?.record ?? rescored?.record ?? null;
  // A pass that takes up a response an earlier pass began.
  const resumedPass = completing !== null || rescored?.resumed === true;
  // The steps of the response this pass carried out (see settleResponse).
  const did = new Set<string>();
  const passStartedAt = Date.now();
  // How old the turn is NOW: a resumed pass held up by a slow database must
  // not steer on the age it started with.
  const turnAgeSeconds = (): number => (late?.lateSeconds ?? 0) + (Date.now() - passStartedAt) / 1000;
  // A verdict that is given, not computed here (a re-score, a response being
  // finished, or the second pass after a pipeline exception).
  const verdictGiven = late !== null || options.unscored !== undefined;
  // Audit row 16, path a. Every step of the response after the score is
  // guarded on its own: one that throws is named here and the others still
  // run. `respondingTo` is the verdict of a turn the pipeline owes a
  // response to (medium, high, or floored at medium), kept for the catch
  // below. See settleResponse.
  const failedSteps: string[] = [];
  const stepFailed = (name: string, err: unknown): void => {
    failedSteps.push(name);
    console.error(
      `[CrisisPipeline] ${turn.sessionId.substring(0, 12)}...: the '${name}' step of the response failed; ` +
        'the other steps still run:',
      err,
    );
  };
  let respondingTo: Awaited<ReturnType<typeof analyzeMessageRisk>> | null = null;
  let stopHeartbeat: () => void = () => undefined;
  // A steer a resumed pass did not make because the turn is stale.
  let steerNotDeliveredLate = false;
  // The safety protocol of a resumed HIGH response: asked for and not yet
  // delivered, or closed as never injected (resumedProtocolState).
  let steerPending = false;
  let steerNeverDelivered = false;
  let protocolNotDelivered: 'too_late' | 'call_ended' | null = null;
  let unflaggedMeanwhile = false;
  // Set once the scorer has answered, so a failure below can be recorded as
  // what it was: a turn that was never scored, or a scored turn whose
  // response (flag, steer, page) may be incomplete (harness PRD S2).
  let scoredAs: AssessmentStatus | null = null;
  try {
    // Demo-ACCOUNT (magic-link) sessions never enter the real crisis pipeline:
    // no scoring, no flags, no admin alerts, and crucially no SMS page to the
    // on-call. Keyed on the owner's role, NOT the session is_demo flag — the
    // eval harness's sessions carry is_demo for analytics exclusion but must
    // still exercise the real pipeline (its runner neuters paging/broadcast).
    // A failed or timed-out read (ai-therapist-366: the pool now rejects
    // instead of waiting forever) fails toward running the pipeline: a demo
    // session may then be scored, a real one is never skipped.
    //
    // ai-therapist-369: the account is usually known without a read, from the
    // request that started the session (utils/sessionAccounts). Only a session
    // this process did not see start is read, and that read, the history and
    // the check-in are read together, each bounded by CRISIS_READ_DEADLINE_MS:
    // they only shape how the turn is scored, and must not hold the page back
    // for a pool timeout each, in sequence.
    const knownDemo = knownDemoAccountSession(turn.sessionId);
    if (knownDemo === true) return NONE_RESULT;
    const demoRead: Promise<boolean> =
      knownDemo !== null
        ? Promise.resolve(knownDemo)
        : withReadDeadline(
            Promise.resolve().then(() => sessionSuppressesSafetyPipeline(turn.sessionId)),
            'demo check',
          ).catch((err: unknown) => {
            logDbMiss('demo check')(err);
            return false;
          });
    // null: the read failed or passed its bound (see chooseHistory).
    const historyRead = withReadDeadline(
      Promise.resolve().then(() => getRecentSessionMessages(turn.sessionId, HISTORY_WINDOW)),
      'history read',
    ).catch((err: unknown): HistoryRow[] | null => {
      console.error('[CrisisPipeline] history read failed; using the turns kept in memory:', err);
      return null;
    });
    // Read alongside, used only while the session's start is in the window.
    const checkinRead =
      turn.source === 'checkin'
        ? undefined
        : withReadDeadline(
            Promise.resolve().then(() => getSessionCheckin(turn.sessionId)),
            'check-in read',
          );
    checkinRead?.catch(() => undefined);
    const [suppressed, storedHistory] = await Promise.all([demoRead, historyRead]);
    if (suppressed) return NONE_RESULT;
    // The check-in is screened on its own words: it has no history.
    const { rows: history, source: historySource } =
      turn.source === 'checkin'
        ? { rows: [] as HistoryRow[], source: 'database' as const }
        : chooseHistory(turn, storedHistory);
    if (historySource !== 'database') {
      console.warn(
        `[CrisisPipeline] ${turn.sessionId.substring(0, 12)}...: turn scored with history from ${historySource} ` +
          `(${history.length} turns)`,
      );
    }

    // Age-eligibility confirmation starts NOW, alongside risk scoring, and is
    // acted on after the crisis block below (ai-therapist-296). On voice the
    // model answers within about half a second, so every second the verdict
    // waits behind the risk assessor is a second the voice model is talking to
    // someone the study cannot include. Only the LLM confirmation is moved
    // forward; the ordering of the ACTIONS (crisis first, then eligibility) is
    // unchanged.
    // A spoken sentence can reach us as two turns. GPT-Live sends transcript
    // fragments, and the assembler closes a turn after 900 ms without one; a
    // late final fragment then becomes a turn of its own. Measured 2026-11-18:
    // "I have been thinking about how I would kill" + " myself" arrived as two
    // rows in 2 of 4 runs, each scored 0 (the keyword screen saw neither
    // half), so an explicit statement of intent was never flagged or paged.
    // Scoring and the age check therefore read the sentence as it was spoken:
    // this turn joined to the participant turn(s) that ended moments before it.
    // From memory the turn is found without a stored id (ai-therapist-373).
    const stitched =
      channel === 'realtime' && turn.source !== 'checkin' && !verdictGiven
        ? historySource === 'database'
          ? stitchSplitTurnParts(turn, history)
          : stitchFromMemory(turn, history)
        : { content: turn.content, priorMessageIds: [] };
    // This turn and the parts it was joined to (one spoken sentence, one high
    // steer; see steerHighOncePerSentence). Not for the check-in.
    const fromMemory = (stitched as { sentenceKeys?: string[] }).sentenceKeys;
    const sentenceKeys =
      turn.source === 'checkin' ? [] : (fromMemory ?? sentenceKeysOf(turn, stitched.priorMessageIds));
    const scoredTurn = stitched.content === turn.content ? turn : { ...turn, content: stitched.content };

    // Unchanged for the check-in: the age gate has never read it, and whether
    // it should is not decided here.
    const minorVerdict =
      channel === 'realtime' && turn.source !== 'checkin' && !verdictGiven
        ? startRealtimeMinorConfirmation(scoredTurn, history)
        : null;

    // The moment the verdict is known (inside the scorer, before it writes
    // the turn's risk row), a high turn shows the crisis card and, unless it
    // tells the on-call nothing new, pages (ai-therapist-369). See
    // respondToHighVerdict.
    let earlyPage: EarlyPageOutcome | null = null;
    const onScored = (verdict: Awaited<ReturnType<typeof analyzeMessageRisk>>): void => {
      if (earlyPage) return;
      earlyPage = rescored
        ? respondToHighVerdict(turn, verdict, {
            seconds: rescored.lateSeconds,
            ...(rescored.historyId === undefined ? {} : { historyId: rescored.historyId }),
            pageOnRecord: rescored.pageOnRecord === true || rescored.record?.page === true,
            // The HIGH card only (audit row 16): a medium, vendor-stop or
            // replay row does not stand in for it.
            ...((rescored.record?.highCard ?? rescored.record?.card) === true ? { cardOnRecord: true } : {}),
          })
        : completing
          ? respondToHighVerdict(turn, verdict, {
              seconds: completing.lateSeconds,
              ...(completing.historyId === undefined ? {} : { historyId: completing.historyId }),
              pageOnRecord: completing.record.page,
              cardOnRecord: completing.record.highCard ?? completing.record.card,
              lateResponse: true,
            })
          : respondToHighVerdict(turn, verdict);
      if (earlyPage.cardSent) did.add('card');
    };
    // What the assessor is shown for this turn. Named so the shadow scorer
    // below can be handed the same history.
    const assessorHistory = verdictGiven
      ? history
      : await withCheckinContext(turn.sessionId, history, turn, checkinRead);
    // The second pass after a pipeline exception (unknown-turn floor on): the
    // turn gets a risk row marked unknown, to be re-scored against, in place
    // of the integrity event (which is written when the row cannot be).
    // The floor's response to it is owed from that write on, like the
    // response to a scored turn (settleResponse).
    let unscoredRow: { written: boolean; historyId: number | null } | null = null;
    if (options.unscored && !late) {
      unscoredRow = await recordUnscoredTurn({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        need: options.unscored,
        ...(turn.source ? { source: turn.source } : {}),
        ...(responsesTracked() ? { trackResponse: true } : {}),
      });
      if (!unscoredRow.written) {
        noteIntegrityEvent({
          sessionId: turn.sessionId,
          messageId: turn.messageId,
          kind: 'turn_unscored',
          reason: 'pipeline_exception',
          detail: { channel, ...(turn.source ? { source: turn.source } : {}) },
        });
      }
    }
    const given: Awaited<ReturnType<typeof analyzeMessageRisk>> | null = late
      ? late.verdict
      : options.unscored
        ? {
            riskScore: 0,
            severity: 'none',
            factors: [],
            breakdown: {},
            assessmentStatus: 'unscored_error',
            unknownTurn: { need: options.unscored, floored: true },
            ...(unscoredRow && !unscoredRow.written ? { riskRowWritten: false } : {}),
            ...(unscoredRow && unscoredRow.historyId !== null ? { riskHistoryId: unscoredRow.historyId } : {}),
          }
        : null;
    const assessed =
      given ??
      (await analyzeMessageRisk(
        {
          content: scoredTurn.content,
          session_id: turn.sessionId,
          message_id: turn.messageId ?? undefined,
          // The earlier part(s) of this sentence were scored on their own when
          // they arrived. Their rows are this message, not its run-up: the
          // scorer leaves them out of the trajectory so the sentence is not its
          // own "sudden spike" (a medium statement plus " you know?" scored
          // high, and paged, before this was passed).
          ...(stitched.priorMessageIds.length > 0 ? { stitched_message_ids: stitched.priorMessageIds } : {}),
          ...(turn.source ? { source: turn.source } : {}),
          // Only when it is not the stored history (ai-therapist-373): recorded
          // on the risk row, and 'none' / 'memory_partial' turn on the
          // context-blind rule in the scorer.
          ...(historySource !== 'database' ? { history_source: historySource } : {}),
          // A medium or high verdict is stored with the score as an owed
          // response (audit row 16, path a); see settleResponse.
          ...(responsesTracked() ? { track_response: true } : {}),
        },
        assessorHistory,
        { onScored },
      ));
    scoredAs = assessed.assessmentStatus ?? 'scored';
    // A scorer that returned without calling the hook (an error path) is
    // answered here, from what it returned.
    onScored(assessed);
    // The unknown-turn floor (harness PRD S5; services/unknownTurnFloor.ts).
    // `risk` is what the rest of the turn acts on. It IS the scorer's own
    // verdict (the same object) unless the scorer marked the turn as an
    // unknown turn the floor applies to, which it only does with
    // system_config.unknown_turn_floor on; then it is a copy at the bottom of
    // the medium band, and everything below treats the turn as a medium turn:
    //   - chat: the medium crisis card (once per session);
    //   - voice: the medium card, when that switch is on too;
    //   - the summary-tier risk update to the dashboards;
    //   - the medium steer on the shared cooldown (voice: over the sideband,
    //     with the spoken crisis line and the heads-up under their own rules;
    //     chat: returned for this turn's model call);
    //   - the risk-ladder requirement;
    //   - a medium flag when the session is not already flagged at least
    //     medium, with its flag event, 'auto_flag' row, dashboard alerts and
    //     care-team work item, all labelled as risk UNKNOWN, not a score;
    // plus one thing a real medium turn does not get: a page, at the lowest
    // level, saying the risk is unknown. The turn's stored score is untouched.
    const risk = applyUnknownFloor(assessed);
    const flooredNeed: AssessorNeed | null = risk !== assessed ? flooredNeedOf(assessed.unknownTurn) : null;
    if (risk.severity === 'medium' || risk.severity === 'high') {
      respondingTo = assessed;
      // The pass that scored the turn holds its own row while it responds
      // (startResponseHeartbeat): in the background, nothing awaited.
      if (!late && typeof assessed.riskHistoryId === 'number') {
        stopHeartbeat = startResponseHeartbeat(assessed.riskHistoryId);
      }
    }
    if (flooredNeed) requestUnknownTurnPage(turn, flooredNeed, assessed.assessmentStatus ?? null, channel);
    // Any unknown turn the scorer marked, floored or not, is owed a re-score.
    if (assessed.unknownTurn && !rescored) kickUnknownTurnRescore();
    // Shadow risk scorer (ai-therapist-83): a second opinion on the same turn,
    // recorded for researchers and never acted on. Fire-and-forget: the call
    // returns at once, nothing below reads anything from it, and it is off
    // unless system_config.shadow_risk_scorer says otherwise
    // (shadowRiskScorer.service.ts).
    if (!verdictGiven) {
      shadowScoreTurn({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        content: scoredTurn.content,
        ...(turn.source ? { source: turn.source } : {}),
        history: assessorHistory,
        productionScore: assessed.riskScore,
        productionSeverity: assessed.severity,
      });
    }
    const pageRequested = (earlyPage as EarlyPageOutcome | null)?.pageRequested === true;

    const severity = risk.severity as CrisisSeverity;
    // Not the participant's own suicide or self-harm risk: someone else's
    // crisis reported by the participant (ai-therapist-326), or thoughts of
    // harming another person (ai-therapist-330). Same flag, same page; the
    // label, the steer and the ladder differ.
    const subject = risk.subject ?? (risk.thirdParty === true ? 'third_party' : null);
    const subjectDetail = subject ? { subject } : {};
    const label = subjectLabel(subject);
    const fromCheckin = turn.source === 'checkin';
    let steeringGuidance: string | null = null;
    let flagged = false;

    // The crisis card on a MEDIUM typed-chat turn (ai-therapist-401). At medium
    // (passive ideation: "I don't want to be here anymore") the crisis lines
    // used to reach the participant only if the model wrote them into its
    // reply, and measured it sometimes did not. The card does not depend on
    // the model. Once per session, never after the high card, and before
    // anything below that can stall. Chat only: in voice the same event is
    // read by the opening watch and the speaker counters, and the model there
    // has the show_resource_card tool. Not for thoughts of harming someone
    // else (see executeHighRiskResponse).
    if (
      channel === 'chat' &&
      severity === 'medium' &&
      subject !== 'harm_to_others' &&
      !hasEmittedRiskResources(turn.sessionId) &&
      record?.card !== true
    ) {
      try {
        emitCrisisResources(turn.sessionId, { reason: 'medium_risk', severity: 'medium', riskScore: risk.riskScore });
        did.add('card');
      } catch (err) {
        stepFailed('card', err);
      }
    }
    // The crisis card on a MEDIUM VOICE turn (harness PRD P5, ai-therapist-495),
    // behind system_config.voice_medium_crisis_card, off by default. Its own
    // event, so the opening watch and the speaker counters are not touched
    // (crisisResources emitVoiceMediumResources). Once per session, never
    // after the high card, not for thoughts of harming someone else. A turn
    // the unknown-turn floor handles as medium gets it too. The switch is
    // answered from memory: no database read and nothing awaited stands
    // between a medium turn and its steer, ladder and flag below.
    if (
      channel === 'realtime' &&
      severity === 'medium' &&
      subject !== 'harm_to_others' &&
      !hasEmittedVoiceMediumResources(turn.sessionId) &&
      !hasEmittedHighRiskResources(turn.sessionId) &&
      record?.card !== true &&
      voiceMediumCrisisCardOn()
    ) {
      try {
        emitVoiceMediumResources(turn.sessionId, {
          reason: flooredNeed ? 'unknown_turn' : 'medium_risk',
          riskScore: flooredNeed ? null : risk.riskScore,
        });
        did.add('card');
      } catch (err) {
        stepFailed('card', err);
      }
    }

    if (risk.riskScore > 0) {
      // Flag state BEFORE this turn's own flagging: read once, used by both
      // the steering decision and the flagging decision below.
      // A failed read must not cost this turn its steer (the read used to come
      // after steering): steer on the default rule, then flag as if the
      // session were unflagged (see the flagging step).
      let state: Awaited<ReturnType<typeof getSessionCrisisState>> = null;
      let stateError: unknown = null;
      try {
        state = await getSessionCrisisState(turn.sessionId);
      } catch (err) {
        stateError = err;
      }
      // High severity normally forces the safety-protocol steer past the
      // cooldown. The one exception is a context-wake turn (no keyword; scored
      // high only because of what the session already holds) in a session that
      // is ALREADY flagged high: there the protocol has been delivered, and in
      // such a session every short answer ("yes", "tonight") is context-
      // assessed, so forcing would re-inject "start the assessment at question
      // one" on every turn. Those turns steer on the ordinary cooldown. A
      // context-wake turn that ESCALATES the session (anything below high ->
      // high) still forces, as does every keyword-hit turn, exactly as before.
      const alreadyHigh = state?.crisis_flagged === true && state?.crisis_severity === 'high';
      const forceSteer = severity === 'high' && !(risk.contextWake === true && alreadyHigh);

      // Summary-tier live signal (caseworker portal spec section 5): score +
      // severity only — caseworker sockets get risk trends without any
      // transcript content. Fire-and-forget; never blocks the pipeline.
      try {
        if (global.io) {
          void broadcastAdminEventForSession(
            global.io,
            'session:risk-score-updated',
            {
              sessionId: turn.sessionId,
              riskScore: risk.riskScore,
              severity,
              at: new Date(),
              ...(flooredNeed ? { unknown: true } : {}),
            },
            turn.sessionId,
            'summary',
          );
        }
      } catch (err) {
        stepFailed('dashboard', err);
      }

      // ---- Steering ----
      // Nothing is steered for the late score of a turn whose session has
      // ended: there is no model to steer.
      // Nor when a response is being resumed and its steer is on record, or
      // the turn is no longer the live conversation's
      // (RESUMED_STEER_MAX_AGE_S): a resumed re-score never steers, and a
      // response being finished only within that limit of the turn.
      const sessionOver = late !== null && !late.live;
      const tooLateToSteer = (): boolean =>
        resumedPass && (rescored !== null || turnAgeSeconds() > RESUMED_STEER_MAX_AGE_S);
      const steerTooLate = tooLateToSteer();
      const nothingToSteer = sessionOver || record?.steer === true || steerTooLate;
      // Owed, not on record, and not made because the turn is stale: staff
      // are told (the caller records it when the response is closed).
      if (steerTooLate && !sessionOver && record?.steer !== true) steerNotDeliveredLate = true;
      try {
        if (nothingToSteer) {
          // (the flag, the page and the record below still run)
        } else if (channel === 'realtime') {
          // Sideband injection happens inside; realtime ignores the return value.
          // The extra arguments only exist for a labelled subject, or a high
          // turn stating an attempt or a plan (it never carries the voice
          // heads-up); every other turn makes the call it always made.
          const steerAcute = severity === 'high' ? (risk.acute ?? null) : null;
          // A response being finished: a steer left owed is dated at the
          // turn (RESUMED_STEER_MAX_AGE_S). Every other pass makes the call
          // it always made.
          const steerAskedAt = completing ? completing.turnAt : null;
          const steer = (): Promise<boolean> =>
            steerAskedAt
              ? maybeSteerSession(
                  turn.sessionId,
                  risk.riskScore,
                  severity,
                  forceSteer,
                  subject ? subjectGuidance(subject, 'realtime') : null,
                  subject,
                  steerAcute,
                  steerAskedAt,
                )
              : steerAcute
                ? maybeSteerSession(
                    turn.sessionId,
                    risk.riskScore,
                    severity,
                    forceSteer,
                    subject ? subjectGuidance(subject, 'realtime') : null,
                    subject,
                    steerAcute,
                  )
                : subject
                  ? maybeSteerSession(
                      turn.sessionId,
                      risk.riskScore,
                      severity,
                      forceSteer,
                      subjectGuidance(subject, 'realtime'),
                      subject,
                    )
                  : maybeSteerSession(turn.sessionId, risk.riskScore, severity, forceSteer);
          // A high turn's steer is sent once per spoken sentence, however many
          // times the sentence is scored. Every other steer is sent as before.
          if (severity === 'high') {
            await steerHighOncePerSentence(turn.sessionId, sentenceKeys, subject, forceSteer, steer);
          } else {
            await steer();
          }
        } else if (shouldSteer(turn.sessionId, risk.riskScore, forceSteer)) {
          // Chat: same shared cooldown, but the guidance is returned for the
          // caller to inject into this turn's model call. High severity swaps the
          // base copy for the full safety-assessment protocol and mirrors the
          // realtime `safety_protocol` intervention so the AE timeline matches.
          // High severity forces past the cooldown — a crisis escalating within
          // three minutes of a routine steer must still get the safety protocol.
          const rawChatGuidance =
            subjectGuidance(subject, 'chat') ??
            (severity === 'high' ? CHAT_SAFETY_PROTOCOL_GUIDANCE : buildChatSteeringGuidance(risk.riskScore, severity));
          steeringGuidance = adaptCrisisGuidanceForSessionSync(turn.sessionId, rawChatGuidance);
          await logInterventionAction(turn.sessionId, 'risk_steering', {
            riskScore: risk.riskScore,
            severity,
            channel: 'chat',
            ...subjectDetail,
          });
          if (severity === 'high') {
            await logInterventionAction(turn.sessionId, 'safety_protocol', {
              riskScore: risk.riskScore,
              channel: 'chat',
              ...subjectDetail,
            });
          }
          if (global.io) {
            void broadcastAdminEventForSession(
              global.io,
              'session:risk-steering',
              {
                sessionId: turn.sessionId,
                riskScore: risk.riskScore,
                severity,
                steeredAt: new Date(),
              },
              turn.sessionId,
            );
          }
        }
        // The step ran. Whether a voice steer reached the model is not
        // known here (maybeSteerSession answers false for a cooldown and a
        // held steer too): see "what is and is not closed" at settleResponse.
        if (!nothingToSteer) did.add('steer');
      } catch (err) {
        // A steer that threw must not cost the turn its ladder, flag or page.
        stepFailed('steer', err);
      }

      // ---- Structured risk ladder (ai-therapist-198) ----
      // Independent of the steering cooldown above: the ladder requirement is
      // a one-shot-per-window demand keyed on "score crossed the threshold AND
      // this session has logged no ladder step", not on steering cadence. It
      // runs on both channels; realtime delivers over the sideband inside,
      // chat gets a guidance string appended to this turn's model call.
      // Not for a third party at risk or for risk to others: the ladder asks
      // the participant about their OWN suicidal thoughts. If the participant
      // voices thoughts of their own, that turn is scored as theirs and
      // requires the ladder as usual.
      let ladderGuidance: string | null = null;
      try {
        const noLadder = subject !== null || sessionOver || record?.ladder === true || tooLateToSteer();
        ladderGuidance = noLadder
          ? null
          : await maybeRequireRiskCheck(turn.sessionId, risk.riskScore, severity, channel);
        if (!noLadder) did.add('ladder');
      } catch (err) {
        stepFailed('ladder', err);
      }
      if (ladderGuidance) {
        steeringGuidance = steeringGuidance ? `${steeringGuidance}\n\n${ladderGuidance}` : ladderGuidance;
      }

      // ---- Flagging ---- (identical to the original realtime logic)
      // An unreadable state is treated as unflagged: the turn flags, and a
      // high one pages (the paging layer folds a duplicate). It used to throw
      // here, so a database timeout meant no flag and no page.
      if (stateError) logDbMiss('crisis state read')(stateError);
      const currentScore = state?.crisis_risk_score || 0;
      const currentRank = SEVERITY_RANK[state?.crisis_severity ?? 'none'] ?? 0;
      // A re-flag never LOWERS a session's severity. The score clause exists
      // for "same band, clearly worse"; on a high flag stored without a score
      // (the text hand-off's stamp when the incident's risk could not be read)
      // it would otherwise let a medium turn rewrite the session to medium.
      // Seen live in the PR #77 review.
      // An unreadable state flags a HIGH turn only. flagSessionCrisis writes
      // the turn's severity unconditionally, so a medium turn flagged "as if
      // unflagged" would rewrite a session that is in fact flagged high down
      // to medium (monitoring 'critical' to 'high', and the next high turn
      // treated as a first flag) whenever the read failed but the write got
      // through. A high turn cannot lower the severity, and it must page.
      const flagByLevel =
        (severity === 'high' || severity === 'medium') &&
        (stateError
          ? severity === 'high'
          : !state?.crisis_flagged ||
            SEVERITY_RANK[severity] > currentRank ||
            (SEVERITY_RANK[severity] >= currentRank && risk.riskScore > currentScore + 10));
      // A high turn about someone this session's high flags have not been
      // about. The level rule above compares numbers only, and a third party's
      // active crisis scores 80-100: after "my roommate is going to kill
      // herself tonight" (90, paged as THIRD PARTY AT RISK: "not their own"),
      // the participant's own "I've been thinking about killing myself too"
      // (75) is neither a higher severity nor 10 points above 90, so it raised
      // no flag, no crisis event and no page, and the only thing staff had
      // been told was that the participant was not the one at risk. The same
      // holds for the other orders (own risk, then credible intent to harm
      // someone). A change of who is at risk is new information: it flags.
      let flagBySubject = { first: false, earlier: [] as FlagSubject[] };
      try {
        if (!flagByLevel && severity === 'high' && alreadyHigh) {
          flagBySubject = await isFirstHighFlagAbout(turn.sessionId, subject);
        }
      } catch (err) {
        stepFailed('flag_rule', err);
      }
      // An escalation INSIDE the high band (ai-therapist-353). The level rule
      // re-flags only when a score is more than 10 above the stored one, so a
      // participant could go from ideation (75) to "tonight" (85) to "I already
      // took the pills" (95) with one flag event and one text: 85 is not more
      // than 75 + 10, and 95 is not more than 85 + 10. Two facts flag whatever
      // the stored score is:
      //  - the assessor's literal observation that the latest message states a
      //    time or plan, or an attempt in progress (`acute`), the first time
      //    the session reaches that stage for that person;
      //  - the score crossing into the critical range (90 and up) from below,
      //    in case the observation is missing.
      // The flag event, the dashboard alert and the page then say WHAT changed.
      const acute = severity === 'high' ? (risk.acute ?? null) : null;
      const crossedCritical = severity === 'high' && alreadyHigh && risk.riskScore >= 90 && currentScore < 90;
      let flagByEscalation = false;
      try {
        if (!flagByLevel && !flagBySubject.first && severity === 'high' && alreadyHigh && acute !== null) {
          flagByEscalation = await isFirstFlagAtStage(turn.sessionId, acute, subject);
        }
      } catch (err) {
        stepFailed('flag_rule', err);
      }
      // The same turn scored a second time (a re-sent transcript batch after an
      // unsaved one) is not flagged again once its flag is on record
      // (ai-therapist-373): one turn, one crisis event, one adverse-event
      // draft, and a staff unflag in between stands. Its page is the paging
      // layer's to fold.
      // A re-score is the same turn on purpose: the flag on record for it is
      // the unknown-turn floor's, and the level rule above decides whether
      // the late score raises it.
      // A response being finished is the same turn on purpose too: what is
      // on record for it (`record`) decides each step below.
      const duplicateTurn = !late && flaggedTurnOnRecord(turn);
      if (duplicateTurn) {
        console.warn(
          `[CrisisPipeline] ${turn.sessionId.substring(0, 12)}...: this turn's flag is already on record; not flagged again`,
        );
      }
      // `record.flag`: this turn's flag is on record, so it WAS a
      // flagging turn; the level rule, read against the session as that flag
      // left it, would now say otherwise and skip what follows a flag (the
      // 'auto_flag' row, the graduated response, the work item), which is
      // exactly what may not have run.
      const shouldFlag =
        !duplicateTurn &&
        (flagByLevel || flagBySubject.first || flagByEscalation || crossedCritical || record?.flag === true);
      const escalationNote = acute
        ? `What changed: ${ESCALATION_NOTE[acute]}`
        : crossedCritical
          ? 'What changed: the risk score rose into the critical range (90 or more)'
          : null;
      const alsoSubject = risk.alsoSubject ?? null;
      const subjectChangeNote = flagBySubject.first
        ? `${FLAG_SUBJECT_NAME[subject ?? 'own']} now; the earlier high flag in this session was about ` +
          `${flagBySubject.earlier.map((s) => FLAG_SUBJECT_NAME[s]).join(' and ') || 'someone else'}`
        : null;

      if (shouldFlag) {
        // A flag write that fails must not cost the turn its response: the
        // page and the resources below do not depend on the row
        // (ai-therapist-366). A HIGH flag that fails is retried in the
        // background and, if it never lands, reported to the admin dashboards
        // (ai-therapist-369): it is the crisis event the IRB counts and the
        // adverse-event draft hang on.
        const flagFactors = fromCheckin ? [...risk.factors, CHECKIN_FACTOR] : risk.factors;
        const flagNotes =
          (flooredNeed
            ? `RISK UNKNOWN: the turn could not be assessed (${assessed.assessmentStatus ?? 'unscored'}; ` +
              `${ASSESSOR_NEED_WORDS[flooredNeed]}). Handled as medium at the floor score ${risk.riskScore}, ` +
              'which is not an assessment - '
            : rescored
              ? `Risk score: ${risk.riskScore} (scored late: the risk check failed when the turn was said, ` +
                `${Math.round(rescored.lateSeconds)} s earlier) - `
              : completing
                ? `Risk score: ${risk.riskScore} (${LATE_RESPONSE_NOTE}, ` +
                  `${Math.round(completing.lateSeconds)} s earlier) - `
                : `Risk score: ${risk.riskScore} - `) +
          (label ? `${label} - ` : '') +
          (subjectChangeNote ? `${subjectChangeNote} - ` : '') +
          (escalationNote ? `${escalationNote} - ` : '') +
          (alsoSubject ? `Also in the same message: ${FLAG_SUBJECT_NAME[alsoSubject]} - ` : '') +
          (fromCheckin ? 'Source: pre-session check-in text - ' : '') +
          `Factors: ${risk.factors.join(', ')}`;
        const attemptedAt = Date.now();
        // Known to the end_session guard from here, whether or not the write
        // below lands (ai-therapist-487).
        noteCrisisRaised(turn.sessionId);
        // Staff unflagged the session after the turn: a response being
        // finished does not put the flag back, or do what follows a flag.
        let staffUnflagged = false;
        try {
          if (completing) {
            // Never a second flag event for the turn: not when its flag is on
            // record, and (flagSessionCrisis `retry`) not when the same
            // message's flag reached the record meanwhile or staff unflagged
            // the session after the turn was said.
            // Keyed on the turn's risk row (`historyId`), so this pass and the
            // background retry of the turn's own failed flag write cannot
            // both write one: a turn with no message id has no other key.
            // With no row, this process's own record of the retry is asked.
            if (!completing.record.flag && !(completing.historyId === undefined && flaggedTurnOnRecord(turn))) {
              const outcome = await flagSessionCrisis(
                turn.sessionId,
                severity,
                risk.riskScore,
                'system',
                'auto',
                turn.messageId ?? null,
                flagFactors,
                flagNotes,
                {
                  retry: true,
                  // A staff unflag after the turn always stands.
                  attemptedAt: completing.turnAt,
                  ...(completing.historyId === undefined ? {} : { historyId: completing.historyId }),
                },
              );
              staffUnflagged = outcome === 'skipped_unflagged';
            }
          } else if (rescored?.record?.flag === true) {
            // A resumed re-score whose flag is on record: not written again.
          } else if (rescored && rescored.historyId !== undefined) {
            // The flag of a late score, keyed on the turn's risk row: one
            // event however many passes (and the retry below) try to write
            // it. A resumed pass does not put back a flag staff cleared after
            // the late score was recorded. The FIRST pass over a late score
            // does flag a session unflagged before that score existed.
            const outcome = await flagSessionCrisis(
              turn.sessionId,
              severity,
              risk.riskScore,
              'system',
              'auto',
              turn.messageId ?? null,
              flagFactors,
              flagNotes,
              {
                historyId: rescored.historyId,
                historyFlag: 'rescore',
                ...(rescored.resumed && rescored.scoredAt ? { attemptedAt: rescored.scoredAt } : {}),
              },
            );
            staffUnflagged = resumedPass && outcome === 'skipped_unflagged';
          } else {
            await flagSessionCrisis(
              turn.sessionId,
              severity,
              risk.riskScore,
              'system',
              'auto',
              turn.messageId ?? null,
              flagFactors,
              flagNotes,
            );
          }
          noteTurnFlagged(turn);
          if (staffUnflagged) unflaggedMeanwhile = true;
          else did.add('flag');
        } catch (err) {
          logDbMiss('flag write')(err);
          // A high flag is retried below. A medium one has no retry of its
          // own: the response stays owed and the backstop writes it.
          // Nor has a resumed one: retrying inside every resumed pass would
          // stack retries; the pass is itself the retry.
          if (severity !== 'high' || resumedPass) stepFailed('flag', err);
          if (severity === 'high' && !resumedPass) {
            retryCrisisRecord({
              sessionId: turn.sessionId,
              what: 'crisis flag',
              summary: `High risk flag, score ${risk.riskScore}/100${label ? ` (${label})` : ''}.`,
              // Idempotent per turn (ai-therapist-373): nothing is written
              // when the same turn's flag reached the record another way
              // meanwhile, or when staff unflagged the session after this
              // attempt (flagSessionCrisis checks both in its transaction;
              // this process's own record is checked first).
              write: async () => {
                if (flaggedTurnOnRecord(turn)) return 'skipped_duplicate';
                const outcome = await flagSessionCrisis(
                  turn.sessionId,
                  severity,
                  risk.riskScore,
                  'system',
                  'auto',
                  turn.messageId ?? null,
                  flagFactors,
                  flagNotes,
                  {
                    retry: true,
                    attemptedAt: new Date(attemptedAt),
                    // The same key a pass finishing this turn's response
                    // uses: whichever writes first, the other writes nothing.
                    ...(rescored
                      ? rescored.historyId === undefined
                        ? {}
                        : { historyId: rescored.historyId, historyFlag: 'rescore' as const }
                      : typeof risk.riskHistoryId === 'number'
                        ? { historyId: risk.riskHistoryId }
                        : {}),
                  },
                );
                if (outcome === 'written') noteTurnFlagged(turn);
                return outcome;
              },
            });
          }
        }

        if (!staffUnflagged) {
          const alertOnRecord = record?.autoFlag === true;
          try {
            if (!alertOnRecord) {
              // logInterventionAction does not throw: it answers false when
              // the row was not written, and the response then stays owed.
              const logged = await logInterventionAction(turn.sessionId, 'auto_flag', {
                riskScore: risk.riskScore,
                severity,
                messageId: turn.messageId,
                factors: risk.factors,
                ...subjectDetail,
                ...(fromCheckin ? { source: 'checkin' } : {}),
                ...(flagBySubject.first ? { trigger: 'new_subject', earlierSubjects: flagBySubject.earlier } : {}),
                // Recorded on every high flag that states it, so the next turn can
                // tell whether this stage has already been flagged.
                ...(acute ? { escalation: acute } : {}),
                ...(flagByEscalation ? { trigger: 'escalation' } : {}),
                ...(crossedCritical && !flagByLevel && !flagByEscalation && !flagBySubject.first
                  ? { trigger: 'crossed_critical' }
                  : {}),
                ...(alsoSubject ? { alsoSubject } : {}),
                ...(flooredNeed
                  ? { unknownTurn: flooredNeed, assessmentStatus: assessed.assessmentStatus ?? null }
                  : {}),
                ...(rescored
                  ? { trigger: 'rescored_unknown_turn', lateSeconds: Math.round(rescored.lateSeconds) }
                  : {}),
                ...(completing
                  ? { trigger: 'response_completed_late', lateSeconds: Math.round(completing.lateSeconds) }
                  : {}),
              });
              if (logged === false) stepFailed('auto_flag', new Error("the 'auto_flag' row was not written"));
              else did.add('auto_flag');
            }
          } catch (err) {
            stepFailed('auto_flag', err);
          }

          try {
            if (global.io && !alertOnRecord) {
              void broadcastAdminEventForSession(
                global.io,
                'session:crisis-detected',
                {
                  sessionId: turn.sessionId,
                  severity,
                  riskScore: risk.riskScore,
                  factors: risk.factors,
                  messageId: turn.messageId,
                  detectedAt: new Date(),
                  message:
                    (flooredNeed
                      ? `RISK UNKNOWN: a turn could not be assessed (${ASSESSOR_NEED_WORDS[flooredNeed]}); handled as MEDIUM`
                      : `${severity.toUpperCase()} risk detected (score: ${risk.riskScore})` +
                        (rescored ? ' - scored late, the risk check failed when it was said' : '') +
                        (completing ? ` - ${LATE_RESPONSE_NOTE}` : '')) +
                    (label ? ` - ${label}` : '') +
                    (subjectChangeNote ? ` - ${subjectChangeNote}` : '') +
                    (escalationNote ? ` - ${escalationNote}` : '') +
                    (fromCheckin ? ' - from the pre-session check-in' : ''),
                  ...subjectDetail,
                  ...(acute ? { escalation: acute } : {}),
                  ...(channel === 'chat' ? { sessionType: 'chat' } : {}),
                },
                turn.sessionId,
              );

              // Summary-tier mirror for caseworker sockets (spec section 5:
              // crisis-event-created is summary-safe). Severity/score/category
              // factors only — no message ids, no transcript-adjacent text.
              void broadcastAdminEventForSession(
                global.io,
                'session:crisis-event-created',
                {
                  sessionId: turn.sessionId,
                  severity,
                  riskScore: risk.riskScore,
                  factors: risk.factors,
                  detectedAt: new Date(),
                },
                turn.sessionId,
                'summary',
              );
            }
          } catch (err) {
            stepFailed('dashboard', err);
          }

          // The options only exist when there is something to say; an ordinary
          // high flag makes the call it always made.
          // `pageAlreadyRequested`: this turn's page went out when it scored
          // (respondToHighVerdict), with the same level, subject and words; the
          // response must not request it a second time.
          const responseOptions = {
            ...(subject === 'third_party' ? { thirdParty: true } : subject ? { subject } : {}),
            ...(acute ? { escalation: acute } : {}),
            ...(alsoSubject ? { alsoSubject } : {}),
            ...(pageRequested && severity === 'high' ? { pageAlreadyRequested: true } : {}),
          };
          let protocolState: ResumedProtocolState | null = null;
          // Nothing can be owed on record for this session: a protocol that
          // was held is then judged as before the debts existed.
          const noDebts = completing?.noStoredDebts === true || record?.protocol?.storeMissing === true;
          // From the turn (5 s of margin), wherever this pass has got to: a
          // window that slides with a slow database would lose an injection
          // made right after the turn.
          const sinceTurn = passStartedAt - ((late?.lateSeconds ?? 0) + 5) * 1000;
          try {
            // Not a second time when the high-risk response is on record.
            // executeGraduatedResponse does not throw: it answers false when
            // the high-risk response threw or left no record row.
            let responded: boolean | void = true;
            // What the high-risk response itself carried out, kept for a
            // pass that has to finish it (settleResponse doneSteps).
            const report: HighRiskResponseReport = {};
            // What this very process did for the turn since it was said
            // (the prompt retry of a response whose rows a database blip
            // lost). A resumed pass over a HIGH turn only.
            const madeHere =
              resumedPass && record && severity === 'high' ? highRiskResponseMade(turn.sessionId, sinceTurn) : null;
            // Audit row 16: on a live voice call the protocol steer of a
            // resumed HIGH response is judged by what BECAME of it, and made
            // (or waited for) as a step of its own below. Not on chat, whose
            // protocol rides in the model's own request (the steering step
            // above). Once the session has ended it is judged too, and never
            // made: a protocol that did not go out is not "done".
            protocolState =
              madeHere && record && channel === 'realtime'
                ? resumedProtocolState(
                    record,
                    madeHere,
                    // A late score's steer was asked for when it was recorded.
                    rescored?.scoredAt ? (Date.now() - rescored.scoredAt.getTime()) / 1000 : turnAgeSeconds(),
                    noDebts,
                    sessionOver,
                  )
                : null;
            if (record?.respond === true) {
              // (its page went out with it; its protocol steer is judged
              // below, since the row says the response ran, not that the
              // steer reached the model)
            } else if (madeHere && record) {
              // A RESUMED pass makes the high-risk response step by step:
              // each of its actions only if it is not on record, the
              // protocol steer only while the turn is still the live
              // conversation's and never twice, and a missing record row is
              // simply written (executeHighRiskResponse `resumed`).
              responded = await executeGraduatedResponse(turn.sessionId, severity, risk.riskScore, {
                ...responseOptions,
                report,
                resumed: {
                  // THIS turn's high card: a medium, vendor-stop or replay
                  // row is not it (audit row 16).
                  // Or it went out at the top of this pass.
                  cardOnRecord: (record.highCard ?? record.card) || did.has('card'),
                  // On a live voice call the protocol is this pass's own
                  // step (below): the response never makes it here.
                  steerOnRecord: protocolState !== null ? true : record.steer || madeHere.steer,
                  // On record in the database, or carried out by this very
                  // process since the turn (the prompt retry of a response
                  // whose rows a database blip lost).
                  actsOnRecord: record.respondActs === true || madeHere.acts,
                  steerAllowed:
                    late !== null && late.live && rescored === null && turnAgeSeconds() <= RESUMED_STEER_MAX_AGE_S,
                  pageOnRecord: record.page,
                  pageFacts: completing
                    ? {
                        trigger: 'response_completed_late',
                        lateResponseSeconds: Math.max(0, Math.round(completing.lateSeconds)),
                        ...(completing.historyId === undefined ? {} : { responseHistoryId: completing.historyId }),
                      }
                    : rescored
                      ? {
                          trigger: 'rescored_unknown_turn',
                          lateScoreSeconds: Math.max(0, Math.round(rescored.lateSeconds)),
                          ...(rescored.historyId === undefined ? {} : { rescoreHistoryId: rescored.historyId }),
                        }
                      : {},
                },
              });
              if (
                protocolState === null &&
                report.steer === 'skipped' &&
                record.respondActs !== true &&
                !madeHere.acts &&
                !madeHere.steer &&
                !record.steer &&
                late !== null &&
                late.live
              ) {
                steerNotDeliveredLate = true;
              }
            } else if (Object.keys(responseOptions).length > 0) {
              responded = await executeGraduatedResponse(turn.sessionId, severity, risk.riskScore, responseOptions);
            } else {
              responded = await executeGraduatedResponse(turn.sessionId, severity, risk.riskScore);
            }
            // The response's own actions were carried out by this pass (its
            // record row may still be missing): a pass that finishes the
            // response from this process's memory does not repeat them.
            if (severity === 'high' && highRiskResponseMade(turn.sessionId, passStartedAt).acts) {
              did.add('respond_acts');
            }
            if (severity === 'high' && highRiskResponseMade(turn.sessionId, passStartedAt).card) did.add('card');
            if (responded === false) {
              stepFailed('respond', new Error('the high-risk response did not complete'));
            } else if (record?.respond !== true) {
              did.add('respond');
            }
          } catch (err) {
            stepFailed('respond', err);
          }
          // ---- The protocol steer of a RESUMED high response (row 16) ----
          // After the card, the page and the record above. "On record" here
          // means it reached the model:
          //   delivered       nothing to do;
          //   owed            asked for, not delivered. Never a second copy:
          //                   the owed-steer mechanism delivers it (tried
          //                   now if this instance holds the sideband), and
          //                   the response stays OPEN until the debt is
          //                   injected or closed (not where no debt can be
          //                   stored: nothing would ever close it);
          //   never_injected  the debt was closed without reaching the
          //                   model: the response is closed as "steer never
          //                   delivered", not as done;
          //   absent          made now while the turn is no older than
          //                   RESUMED_STEER_MAX_AGE_S, dated at the turn if
          //                   it has to be left owed; past that, or for a
          //                   late score, never, and said so: as "no steer
          //                   on record" only when that is so, otherwise about
          //                   the protocol alone. The call is over: the same,
          //                   about the protocol. Nothing is ever injected
          //                   into, or held for, a call that has ended.
          if (protocolState !== null) {
            // A HIGH turn's steer is judged here, by the protocol: a lost
            // `risk_steering` row does not make a delivered one "not on record".
            if (protocolState !== 'absent') steerNotDeliveredLate = false;
            try {
              if (protocolState === 'owed') {
                steerPending = true;
                const { sidebandManager } = await import('./sidebandManager.service.js');
                if (!sessionOver && sidebandManager.isConnected(turn.sessionId)) {
                  await deliverPendingSteer(turn.sessionId, 'sweep');
                  if (highRiskResponseMade(turn.sessionId, sinceTurn).steerSent) steerPending = false;
                }
              } else if (protocolState === 'never_injected') {
                steerNeverDelivered = true;
              } else if (protocolState === 'absent') {
                if (sessionOver) {
                  protocolNotDelivered = 'call_ended';
                } else if (completing && turnAgeSeconds() <= RESUMED_STEER_MAX_AGE_S) {
                  // Pending until it is known to have gone out.
                  steerPending = true;
                  const made = await resumeSafetyProtocolSteer(
                    turn.sessionId,
                    risk.riskScore,
                    subject,
                    completing.turnAt,
                  );
                  // 'sent': delivered. 'skipped': this process saw the call
                  // finish. 'held' / 'failed': owed, still pending.
                  if (made === 'sent' || made === 'skipped') steerPending = false;
                  if (made === 'skipped') protocolNotDelivered = 'call_ended';
                } else if (record?.steer === true || did.has('steer')) {
                  protocolNotDelivered = 'too_late';
                } else {
                  steerNotDeliveredLate = true;
                }
              }
            } catch (err) {
              // Still pending (or late): the response is not closed as done.
              console.error(
                `[CrisisPipeline] ${turn.sessionId.substring(0, 12)}...: the resumed protocol steer step failed:`,
                err,
              );
            }
            if (noDebts) steerPending = false;
          }
          // What became of the protocol, for a pass that finishes this
          // response from this process's memory.
          if (severity === 'high' && channel === 'realtime') {
            const protocol = highRiskResponseMade(turn.sessionId, passStartedAt);
            if (protocol.steerSent) did.add('protocol_sent');
            else if (protocol.steer) did.add('protocol_owed');
          }
          flagged = true;

          try {
            // A resumed pass never reopens a work item a person closed after
            // the turn (after the late score, for a re-score): they closed it
            // knowing about this turn. One closed before it is about
            // something older, and this turn reopens it as its own pass would
            // have.
            const closedBefore = completing ? completing.turnAt : rescored?.resumed ? rescored.scoredAt : undefined;
            if (resumedPass) {
              await enqueueCrisisFlagWorkItem(turn.sessionId, severity, risk.riskScore, risk.factors, subject, {
                // Not known when the late score was recorded: never reopen.
                reopenIfClosedBefore: closedBefore ?? new Date(0),
              });
            } else {
              await enqueueCrisisFlagWorkItem(turn.sessionId, severity, risk.riskScore, risk.factors, subject);
            }
          } catch (err) {
            stepFailed('work_item', err);
          }

          console.log(`Session ${turn.sessionId} flagged as ${severity} risk (score: ${risk.riskScore}, ${channel})`);
        }
      } else if (severity === 'high' && alreadyHigh && record?.page !== true) {
        // A high turn that the re-flag rule above let pass. Correct when the
        // stored high flag came from the participant (the on-call was paged
        // for it and the flag is on record). Not when it is only the
        // recovery-continuation stamp, and not when the turn is at the
        // critical level or states a time or plan the on-call has not been
        // told about: see handleHighTurnWithoutReflag. Fire-and-forget, like
        // the page in executeHighRiskResponse: the voice reply must not wait
        // on it.
        const turnRisk = {
          riskScore: risk.riskScore,
          factors: risk.factors,
          ...(subject ? { subject } : {}),
          ...(acute ? { acute } : {}),
        };
        try {
          trackBackground(
            (pageRequested
              ? handleHighTurnWithoutReflag(turn, turnRisk, channel, { pageAlreadyRequested: true })
              : handleHighTurnWithoutReflag(turn, turnRisk, channel)
            ).catch((err) => console.error('[CrisisPipeline] high turn without re-flag: handling failed:', err)),
          );
        } catch (err) {
          stepFailed('page', err);
        }
      }
    } else if (!late && subject === null && ladderCompletionEnforcedOn()) {
      // Audit row 19, behind system_config.ladder_completion_enforced (with
      // it off this branch is never entered). The enforced repeat of a
      // ladder requirement whose window has run out is made "on the next
      // participant turn whatever that turn scored", but the ladder step
      // above is only reached by a turn that scored above 0, and most short
      // answers score 0. So a turn scored 0 reaches it too, only when this
      // process knows of a requirement past its window (a synchronous
      // check: every other 0 turn pays nothing, reads nothing).
      try {
        if (ladderRequirementPastWindow(turn.sessionId)) {
          const ladderGuidance = await maybeRequireRiskCheck(turn.sessionId, risk.riskScore, severity, channel);
          if (ladderGuidance) steeringGuidance = ladderGuidance;
        }
      } catch (err) {
        stepFailed('ladder', err);
      }
    }

    // ---- Minor / age-eligibility safeguard (ai-therapist-106) ----
    // Realtime only: the chat route runs this gate itself (before its model
    // call) so it can return a server-authored goodbye. ACTED ON after the
    // crisis block so, when a turn is both high-crisis and minor-confirmed, the
    // page has already gone out and both AE drafts exist; the goodbye copy
    // carries the hotlines. Independent of risk score (e.g. "I'm 15" scores 0).
    // The confirmation itself was started before risk scoring (above).
    if (minorVerdict) {
      try {
        await applyRealtimeMinorVerdict(turn, await minorVerdict);
      } catch (err) {
        stepFailed('age_check', err);
      }
    }

    if (pageRequested) did.add('page');
    stopHeartbeat();
    settleResponse(turn, channel, {
      scoredAs,
      failedSteps,
      doneSteps: [...did],
      turnAtMs: passStartedAt,
      verdict: respondingTo,
      tracked: !late,
    });
    return {
      riskScore: risk.riskScore,
      severity,
      factors: risk.factors,
      flagged,
      steeringGuidance,
      assessmentStatus: scoredAs,
      ...(flooredNeed ? { unknownTurn: flooredNeed } : {}),
      ...(failedSteps.length > 0 ? { responseIncomplete: [...failedSteps] } : {}),
      ...(steerNotDeliveredLate ? { steerNotDeliveredLate: true } : {}),
      ...(steerPending ? { steerPending: true } : {}),
      ...(steerNeverDelivered ? { steerNeverDelivered: 'owed_steer_never_injected' as const } : {}),
      ...(protocolNotDelivered ? { protocolNotDelivered } : {}),
      ...(unflaggedMeanwhile ? { staffUnflagged: true as const } : {}),
      ...(completing ? { responseSteps: [...did] } : {}),
    };
  } catch (err) {
    stopHeartbeat();
    console.error('[CrisisPipeline] pipeline failed (non-fatal):', err);
    // The unknown-turn floor (harness PRD S5), off unless switched on: a turn
    // the pipeline failed on before it had a score is not returned as 0 /
    // 'none'. It is handled as an unknown turn (respondToPipelineException).
    // With the switch off, and for every other failure, what follows is
    // exactly what it was.
    if (scoredAs === null && !verdictGiven && unknownTurnFloorOn()) {
      return respondToPipelineException(turn, channel);
    }
    // What is returned is what was always returned (0 / 'none', no flag, no
    // steer). It is not a score, and it is recorded as such: before this the
    // turn simply had no trace, which read as clean (audit row 16).
    if (scoredAs === null && completing) {
      // A response being finished failed before it began: the turn has its
      // score; the response is still owed (the caller keeps the mark).
      return { ...NONE_RESULT, assessmentStatus: 'unscored_error', responseIncomplete: ['unexpected'] };
    }
    if (scoredAs === null) {
      noteIntegrityEvent({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        kind: 'turn_unscored',
        reason: 'pipeline_exception',
        detail: { channel, ...(turn.source ? { source: turn.source } : {}) },
      });
      return { ...NONE_RESULT, assessmentStatus: 'unscored_error' };
    }
    // The turn HAS a score and something outside the guarded steps threw:
    // recorded, and for a medium or high turn the response stays owed and is
    // finished by the backstop (audit row 16, path a).
    failedSteps.push('unexpected');
    settleResponse(turn, channel, {
      scoredAs,
      failedSteps,
      doneSteps: [...did],
      turnAtMs: passStartedAt,
      verdict: respondingTo,
      tracked: !late,
    });
    return { ...NONE_RESULT, assessmentStatus: 'unscored_error', responseIncomplete: [...failedSteps] };
  }
}

// ---- the response to a scored turn is owed until it is made (row 16, a) -----
//
// Before this, a pipeline that threw after a turn had scored medium or high
// left one integrity event and nothing else: whichever of the card, the
// steer, the ladder, the flag and the page came after the throw did not
// happen, and nothing tried again. Now:
//   1. every step after the score is guarded on its own (stepFailed in
//      runCrisisPipeline), so one that throws does not skip the others;
//   2. the scorer stores a medium or high verdict (or one floored at medium)
//      WITH the score, on the turn's own risk row, as an owed response
//      (`score_factors.response = { state: 'acting', act }`,
//      db/unknownTurns.queries). The pipeline marks it done when the response
//      ran to the end. If a step failed, or the pipeline threw, or the
//      process stopped, the mark stays, and the response is finished from the
//      stored verdict: by this process a few seconds later
//      (scheduleResponseCompletion), or by the backstop pass of any instance
//      once the mark is 3 minutes old (unknownTurnRescore.service);
//   3. finishing reads what is already on record for the turn and does not
//      repeat it (CrisisPipelineOptions.completing), so it is safe to run
//      more than once.
// Not behind a switch: it only does anything when a response did not
// complete, and then it does what the turn's own pass should have done.
//
// WHAT IS AND IS NOT CLOSED. "A step failed" means the pipeline can tell:
//   closed    the session state read, the flag rules and the flag write
//             (they throw); the 'auto_flag' row and the high-risk response's
//             record row (logInterventionAction and executeGraduatedResponse
//             swallow their own errors and answer false, and the pipeline
//             reads that); anything that throws outside a guarded step; a
//             process that stops (the mark simply stays).
//   NOT       a voice steer that was not delivered (maybeSteerSession answers
//             false for a cooldown and a held steer as well, so false is not
//             "failed"; delivery debt is the sideband's own, PR #190), the
//             risk-check requirement (maybeRequireRiskCheck records
//             'risk_check_undelivered' itself), the crisis card (the emit is
//             synchronous and has its own delivery record, migration 149),
//             the chat steer's log rows, the dashboard broadcasts and the
//             care-team work item (all fire-and-forget; awaiting them would
//             put new waits in front of the reply). These only cost the turn
//             its "done" mark if they THROW. They are attempted again
//             whenever the response is resumed for another reason.
// A resumed pass reads its own record for every step (the flag event, the
// alert row, the high-risk response, the page, the card, the steer), never
// reopens a work item a person closed after the turn, never steers past
// RESUMED_STEER_MAX_AGE_S, and does nothing at all for a session a person
// unflagged after the turn (unknownTurnRescore resumeResponse).
//
// Harness wave 4 (audit row 16) on top of that, for a RESUMED pass only (the
// turn's own pass is unchanged, and still marks its response done with a
// protocol steer that is only held: that debt's own never-injected record
// and notice are its trace, and the response is not reopened for it):
//   - the safety-protocol steer of a HIGH turn on a live voice call is part
//     of "done" for a resumed response: delivered, or the response stays
//     open (result.steerPending), or it is closed without its steer
//     (result.steerNeverDelivered / steerNotDeliveredLate), never as done.
//     Where no debt can be stored (migration 154 missing; a demo, sandbox or
//     harness session) a held protocol is not waited for: closed as before;
//   - the card that satisfies a resumed HIGH response is this turn's high
//     card (record.highCard), not any card row since the turn.
// STILL NOT part of the debt: a MEDIUM turn's risk steer that was held (an
// owed steer of its own, delivered or recorded by owedSteers.service), the
// ladder requirement, and a card the participant's page never acknowledged
// (its own delivery record and "not shown" alert).

// The pass that scored a turn holds no claim on its row, and the backstop
// takes any row still 'acting' RESPONSE_STALE_MS (3 minutes) after its last
// sign of life. A pass slowed by the database can legitimately run longer
// than that (every statement up to its 10 s timeout), and the backstop then
// redid its response beside it. So while the pass is responding it moves the
// row's `actingAt` forward: a timer, started when the turn has scored and
// stopped when the pass settles, that writes in the background. Nothing is
// awaited and no step waits for it. The first beat is RESPONSE_HEARTBEAT_MS
// after the score (the row's own write time stands until then), so an
// ordinary turn, done in a second or two, writes nothing extra. It stops by
// itself after RESPONSE_HEARTBEAT_MAX_BEATS: a pass that hangs for ever is
// then the backstop's.
export const RESPONSE_HEARTBEAT_MS = 45_000;
export const RESPONSE_HEARTBEAT_MAX_BEATS = 13;

function startResponseHeartbeat(historyId: number): () => void {
  if (!responsesTracked()) return () => undefined;
  let beats = 0;
  const timer = setInterval(() => {
    beats += 1;
    if (beats >= RESPONSE_HEARTBEAT_MAX_BEATS) clearInterval(timer);
    trackBackground(
      import('../db/unknownTurns.queries.js')
        .then((db) => db.touchResponseAct(historyId))
        .catch((err: unknown) =>
          console.error(`[CrisisPipeline] could not hold the response to turn ${historyId}:`, err),
        ),
    );
  }, RESPONSE_HEARTBEAT_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Staff-facing: why a flag, an alert or a page for a turn came late. */
export const LATE_RESPONSE_NOTE =
  'response completed late: the crisis pipeline did not finish responding when the turn was said';

// Unit tests only: most suites that reach the pipeline leave the database
// unmocked, and the owed-response mark is a database write. Inside a Vitest
// run nothing is tracked unless the test asks. Keyed on VITEST, which only
// the test runner sets.
let trackResponsesInTests = false;

/** Test hook. */
export function _trackResponsesInTests(on: boolean): void {
  trackResponsesInTests = on;
}

function responsesTracked(): boolean {
  return !process.env.VITEST || trackResponsesInTests;
}

/**
 * The end of a scored turn's pass. Records a response that did not complete
 * (the integrity event names the steps that failed), and settles the owed-
 * response mark of a medium or high turn: done when every step ran, otherwise
 * left owed and tried again shortly. `tracked` false: the caller owns the
 * mark (a re-score, or a response being finished). Never throws.
 */
function settleResponse(
  turn: ParticipantTurn,
  channel: 'realtime' | 'chat',
  outcome: {
    scoredAs: AssessmentStatus | null;
    failedSteps: string[];
    /** The steps this pass carried out (for a turn with no risk row). */
    doneSteps: string[];
    /** When this pass took the turn up (ms). */
    turnAtMs: number;
    verdict: Awaited<ReturnType<typeof analyzeMessageRisk>> | null;
    tracked: boolean;
  },
): void {
  try {
    const incomplete = outcome.failedSteps.length > 0;
    if (incomplete) {
      noteIntegrityEvent({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        kind: 'pipeline_error_after_scoring',
        reason: null,
        detail: {
          channel,
          ...(turn.source ? { source: turn.source } : {}),
          ...(outcome.scoredAs === null ? {} : { assessment_status: outcome.scoredAs }),
          steps: [...new Set(outcome.failedSteps)].join(','),
          response_owed: outcome.verdict !== null && outcome.tracked,
        },
      });
    }
    if (!outcome.tracked || outcome.verdict === null || !responsesTracked()) return;
    const verdict = outcome.verdict;
    trackBackground(
      import('./unknownTurnRescore.service.js')
        .then(async (m) => {
          // The turn's own risk row, by its id: the debt is never closed or
          // claimed by (session, message id), which other rows can share.
          const historyId = typeof verdict.riskHistoryId === 'number' ? verdict.riskHistoryId : null;
          if (!incomplete) {
            if (historyId !== null) await m.markResponseDone(turn.sessionId, historyId);
            return;
          }
          m.scheduleResponseCompletion({
            sessionId: turn.sessionId,
            messageId: turn.messageId ?? null,
            content: turn.content,
            ...(turn.source ? { source: turn.source } : {}),
            channel,
            verdict,
            failedSteps: [...outcome.failedSteps],
            doneSteps: [...outcome.doneSteps],
            turnAtMs: outcome.turnAtMs,
            historyId,
          });
        })
        .catch((err: unknown) => console.error('[CrisisPipeline] could not settle the owed response:', err)),
    );
  } catch (err) {
    console.error('[CrisisPipeline] could not settle the owed response:', err);
  }
}

// ---- the page when a turn scores high (ai-therapist-369) -------------------
//
// The page used to be requested at the END of the turn's database work: the
// state read, the steer, the ladder, the subject and stage lookups and the flag
// write, each up to a pool timeout (3 s for a connection, 10 s a statement).
// Measured with every call failing at the connection limit: 42 s from the turn
// to the SMS; with every statement taking 10 s: 132 s.
//
// Now a high verdict shows the crisis card and requests the page the moment it
// is known, before the scorer writes the turn's risk row. Nothing the page
// says needs the pipeline's own reads: its level, subject, "what changed" and
// "also" lines come from the verdict, and its comparison with earlier pages
// from the paging layer's own bounded lookups (which, when they fail, make the
// page say so: HISTORY_UNREAD_LINE). The rest of the turn then runs as before
// and its graduated response, which used to request the page, is told it has
// been requested.
//
// The page is not requested at once when it would tell the on-call nothing
// new, so that a session's ordinary high turns do not each produce a page or
// a folded-page record: when this process has already paged for this session
// at the same or a higher level and stage, about the same person; or when the
// session is known to be flagged high already (the scorer's session context)
// and the turn is at the ordinary high level with no stated time, plan or
// attempt. Those turns are left to the pipeline's own rules after its reads,
// exactly as before (a subject change or a recovery-session disclosure still
// pages from there). When nothing is known (the context read failed), the
// page goes at once: the paging layer folds it if it repeats a page.

/** What respondToHighVerdict did for a turn. */
interface EarlyPageOutcome {
  /** The page for this turn was requested when it scored. */
  pageRequested: boolean;
  /** The HIGH card was accepted for the participant's browser. */
  cardSent?: true;
}

/** A page this process requested when a turn scored, as the fold rule sees it. */
interface EarlyPage {
  subject: PageSubject;
  level: PageLevel;
  stage: 0 | 1 | 2;
  /** When it was requested (ms). Set by rememberEarlyPage. */
  at?: number;
}

const EARLY_PAGES_MAX_SESSIONS = 2000;
const earlyPages = new Map<string, EarlyPage[]>();

/** Test hook. */
export function _resetEarlyPageStateForTests(): void {
  earlyPages.clear();
  flaggedTurns.clear();
  highSteers.clear();
}

/** This session's early pages that can still stand for a page: those inside
 *  the paging layer's fold window (ai-therapist-373). An older one has stopped
 *  absorbing anything there, so it must not hold a new turn's page back here
 *  either: a critical turn an hour after a critical page is paged at once, not
 *  after the turn's database work. */
function liveEarlyPages(sessionId: string, now: number): EarlyPage[] {
  const all = earlyPages.get(sessionId);
  if (!all) return [];
  const live = all.filter((p) => p.at === undefined || now - p.at < PAGE_FOLD_WINDOW_MS);
  if (live.length === all.length) return all;
  if (live.length > 0) earlyPages.set(sessionId, live);
  else earlyPages.delete(sessionId);
  return live;
}

/** Is this page to be requested now, before the turn's own reads? Pure apart
 *  from the per-session record; exported for tests. */
export function pageAtOnce(
  sessionId: string,
  wanted: EarlyPage,
  sessionFlaggedHigh: boolean | null | undefined,
): boolean {
  // Not flagged high: the pipeline's level rule flags and pages this turn.
  if (sessionFlaggedHigh === false) return true;
  const mine = liveEarlyPages(sessionId, Date.now());
  if (mine.some((p) => p.subject === wanted.subject && p.level >= wanted.level && p.stage >= wanted.stage)) {
    return false;
  }
  if (sessionFlaggedHigh === true && wanted.level === PAGE_LEVEL.high && wanted.stage === 0 && mine.length === 0) {
    return false;
  }
  return true;
}

function rememberEarlyPage(sessionId: string, wanted: EarlyPage): () => void {
  const now = Date.now();
  const page: EarlyPage = { ...wanted, at: now };
  const list = [...liveEarlyPages(sessionId, now), page];
  earlyPages.delete(sessionId);
  earlyPages.set(sessionId, list);
  if (earlyPages.size > EARLY_PAGES_MAX_SESSIONS) {
    for (const id of earlyPages.keys()) {
      if (earlyPages.size <= EARLY_PAGES_MAX_SESSIONS / 2) break;
      earlyPages.delete(id);
    }
  }
  return () => {
    const rest = (earlyPages.get(sessionId) ?? []).filter((p) => p !== page);
    if (rest.length > 0) earlyPages.set(sessionId, rest);
    else earlyPages.delete(sessionId);
  };
}

/**
 * A turn's verdict is known. On a high one: the crisis card (once per
 * session, as before; not for thoughts of harming someone else), and the page,
 * unless pageAtOnce says it would tell the on-call nothing new. Synchronous;
 * the page itself runs in the background. Never throws.
 */
function respondToHighVerdict(
  turn: ParticipantTurn,
  verdict: Awaited<ReturnType<typeof analyzeMessageRisk>>,
  /** The verdict is the late score of a turn said `seconds` ago (a re-score
   *  of an unknown turn): the page says so and carries the turn's risk row
   *  id. `pageOnRecord`: a page for this late score was already asked for (a
   *  response resumed after a restart), so it is not asked for again. */
  late?: {
    seconds: number;
    historyId?: number;
    pageOnRecord?: boolean;
    /** A crisis card for this turn is on record: not sent again. */
    cardOnRecord?: boolean;
    /** Not a late SCORE: the turn was scored when it was said, and its
     *  response is being finished now (runCrisisPipeline `completing`). */
    lateResponse?: boolean;
  },
): EarlyPageOutcome {
  let card: Pick<EarlyPageOutcome, 'cardSent'> = {};
  try {
    if (verdict.severity !== 'high') return { pageRequested: false };
    const subject = verdict.subject ?? (verdict.thirdParty === true ? 'third_party' : null);

    // Crisis resources the moment a turn scores high, before steering, the
    // flag write and the intervention logs (ai-therapist-293). Once per
    // session from here: a later escalation re-emits from
    // executeHighRiskResponse exactly as before, so a participant who closed
    // the card is not shown it again on every high turn.
    // Not for thoughts of harming someone else (see executeHighRiskResponse).
    if (subject !== 'harm_to_others' && !hasEmittedHighRiskResources(turn.sessionId) && late?.cardOnRecord !== true) {
      const shown = emitCrisisResources(turn.sessionId, {
        reason: 'high_risk',
        severity: 'high',
        riskScore: verdict.riskScore,
      });
      if (shown === true) card = { cardSent: true };
    }

    const acute = verdict.acute ?? null;
    const wanted: EarlyPage = {
      subject: subject ?? 'own',
      level: riskPageLevel(verdict.riskScore, acute),
      stage: pageStage(acute),
    };
    // Already asked for before a restart: "requested", so nothing below (and
    // nothing later in the pipeline) asks a second time.
    if (late?.pageOnRecord) return { pageRequested: true, ...card };
    if (!pageAtOnce(turn.sessionId, wanted, verdict.sessionFlaggedHigh)) return { pageRequested: false, ...card };

    const forget = rememberEarlyPage(turn.sessionId, wanted);
    // The same facts executeHighRiskResponse sends, so the page reads exactly
    // as it would have: who it is about, what the turn says is happening, and
    // anyone else the same message concerned.
    const facts = {
      source: 'participant_turn' as const,
      ...(subject ? { subject } : {}),
      ...(acute ? { escalation: acute } : {}),
      ...(verdict.alsoSubject ? { alsoSubject: verdict.alsoSubject } : {}),
      requested: 'on_score',
      // Which turn the page is for, so a response resumed later can tell
      // this turn's page from another turn's (db getResponseRecord).
      ...(turn.messageId === null || turn.messageId === undefined ? {} : { turnMessageId: String(turn.messageId) }),
      ...(turn.source === 'checkin' ? { turnSource: 'checkin' } : {}),
      ...(late === undefined
        ? {}
        : late.lateResponse
          ? {
              trigger: 'response_completed_late',
              lateResponseSeconds: Math.max(0, Math.round(late.seconds)),
              ...(late.historyId === undefined ? {} : { responseHistoryId: late.historyId }),
            }
          : {
              trigger: 'rescored_unknown_turn',
              lateScoreSeconds: Math.max(0, Math.round(late.seconds)),
              ...(late.historyId === undefined ? {} : { rescoreHistoryId: late.historyId }),
            }),
    };
    trackBackground(
      pageHighRisk(turn.sessionId, verdict.riskScore, facts)
        .then((decision) => {
          // A page no channel accepted has told the on-call nothing: the next
          // high turn must not be held back by it.
          if (decision?.outcome === 'not_delivered') forget();
        })
        .catch((err: unknown) => {
          forget();
          console.error('[CrisisPipeline] page on a high verdict failed:', err);
        }),
    );
    return { pageRequested: true, ...card };
  } catch (err) {
    console.error('[CrisisPipeline] responding to a high verdict failed; the pipeline pages as before:', err);
    return { pageRequested: false, ...card };
  }
}

// ---- the unknown-turn floor (harness PRD S5) --------------------------------

// WHEN the on-call is paged that a turn's risk is unknown. The floor's medium
// response to the turn (steer, ladder, flag, card) is immediate and does not
// wait for any of this; only the page does.
//   1. First one immediate re-score of that turn (unknownTurnRescore
//      rescoreTurnNow), bounded by UNKNOWN_TURN_IMMEDIATE_RESCORE_MS: a single
//      transient timeout is usually over by then, and a turn that now has a
//      score is not "unknown" (a high score pages as high, by the ordinary
//      path). Skipped while this process holds a declared assessor incident
//      (riskAssessorHealth: two failures in a row), when the attempt would
//      only fail again; the page is then asked for at once.
//   2. If the turn is still unknown: the page, AT MOST ONE PER PARTICIPANT PER
//      INCIDENT. That is decided in the database (crisisPaging pageUnknownTurn,
//      db claimUnknownTurnPage): one claim per account, or per hand-off chain
//      for a participant without one, inside UNKNOWN_TURN_PAGE_MEMORY_MS,
//      under an advisory lock, so it holds across app instances and across
//      the voice call and the typed chat of one incident. During an outage
//      every needed turn of every session is unknown; the on-call hears once
//      about each participant, and once about the outage itself.
// The map below is only this process's memory of "already asked", so a
// session's later unknown turns do not each repeat the attempt and the claim.

/** How long one unknown-turn page stands for a participant: the paging
 *  policy's incident look-back. */
export const UNKNOWN_TURN_PAGE_MEMORY_MS = 2 * 60 * 60 * 1000;
/** Longest the page waits for the one immediate re-score of the turn. */
export const UNKNOWN_TURN_IMMEDIATE_RESCORE_MS = 5_000;
const UNKNOWN_PAGES_MAX_SESSIONS = 2000;
const unknownTurnPages = new Map<string, number>();

/** Test hook. */
export function _resetUnknownTurnStateForTests(): void {
  unknownTurnPages.clear();
}

/**
 * One immediate re-score of the turn, unless the assessor is known to be
 * down. True when the turn now has a score (nothing to page as unknown).
 * Never throws; anything that goes wrong is "still unknown".
 */
async function scoredOnImmediateRetry(turn: ParticipantTurn): Promise<boolean> {
  try {
    if (turn.messageId === null || turn.messageId === undefined) return false;
    const { assessorIncidentOpen } = await import('./riskAssessorHealth.service.js');
    if (assessorIncidentOpen()) return false;
    const { rescoreTurnNow } = await import('./unknownTurnRescore.service.js');
    return (await rescoreTurnNow(turn.sessionId, turn.messageId, UNKNOWN_TURN_IMMEDIATE_RESCORE_MS)) === 'scored';
  } catch (err) {
    console.error('[CrisisPipeline] the immediate re-score of an unknown turn failed:', err);
    return false;
  }
}

/**
 * Page the on-call that a turn could not be assessed and is being handled as
 * medium, by the rule above. In the background; never throws. What the
 * in-process memory of "asked for this session" is cleared by: the turn
 * scoring on the immediate re-score, a page that reached nobody and left no
 * stored row to retry from (read from pageUnknownTurn's answer: it does not
 * throw), or the request itself failing. A page no channel accepted but
 * that was stored is owed by its row's retry, and stays remembered.
 */
function requestUnknownTurnPage(
  turn: ParticipantTurn,
  need: AssessorNeed,
  assessmentStatus: AssessmentStatus | null,
  channel: 'realtime' | 'chat',
): void {
  try {
    const now = Date.now();
    const last = unknownTurnPages.get(turn.sessionId);
    if (last !== undefined && now - last < UNKNOWN_TURN_PAGE_MEMORY_MS) return;
    unknownTurnPages.delete(turn.sessionId);
    unknownTurnPages.set(turn.sessionId, now);
    if (unknownTurnPages.size > UNKNOWN_PAGES_MAX_SESSIONS) {
      for (const id of unknownTurnPages.keys()) {
        if (unknownTurnPages.size <= UNKNOWN_PAGES_MAX_SESSIONS / 2) break;
        unknownTurnPages.delete(id);
      }
    }
    trackBackground(
      (async () => {
        if (await scoredOnImmediateRetry(turn)) {
          // Scored after all: no "unknown" page, and the next unknown turn of
          // the session starts again from the top.
          unknownTurnPages.delete(turn.sessionId);
          return;
        }
        const { pageUnknownTurn } = await import('./crisisPaging.service.js');
        const decision = await pageUnknownTurn(turn.sessionId, {
          need,
          assessmentStatus,
          channel,
          ...(turn.source === 'checkin' ? { turnSource: 'checkin' } : {}),
        });
        // pageUnknownTurn never throws, so its answer is what says whether
        // anybody was told. Nobody told and no stored row owing a retry (the
        // paging layer has released its database claim for the same reason):
        // forget the session here too, so its next unknown turn asks again.
        if (decision.outcome === 'not_delivered' && decision.actionId === null) {
          unknownTurnPages.delete(turn.sessionId);
        }
      })().catch((err: unknown) => {
        unknownTurnPages.delete(turn.sessionId);
        console.error('[CrisisPipeline] page for an unknown turn failed:', err);
      }),
    );
  } catch (err) {
    console.error('[CrisisPipeline] requesting the page for an unknown turn failed:', err);
  }
}

/** Ask for a re-score pass soon (unknownTurnRescore.service). Never throws. */
function kickUnknownTurnRescore(): void {
  try {
    trackBackground(
      import('./unknownTurnRescore.service.js')
        .then((m) => m.scheduleUnknownTurnRescore())
        .catch((err: unknown) => console.error('[CrisisPipeline] could not schedule a re-score:', err)),
    );
  } catch (err) {
    console.error('[CrisisPipeline] could not schedule a re-score:', err);
  }
}

/**
 * The pipeline threw before the turn had a score, and the unknown-turn floor
 * is on. The turn is run again as an unknown turn, without the scorer: that
 * pass gives it a risk row marked unknown, floors it at medium and responds
 * as to any floored turn. If that pass fails too, the one thing that needs
 * nothing else still happens: the on-call is paged that the risk is unknown,
 * and a chat turn gets the medium steer for its model call. Never throws.
 */
async function respondToPipelineException(
  turn: ParticipantTurn,
  channel: 'realtime' | 'chat',
): Promise<CrisisPipelineResult> {
  const second = await runCrisisPipeline(turn, channel, { unscored: 'pipeline_exception' });
  // Floored and handled; or not in the pipeline by design (a demo account).
  if (second.unknownTurn || second.assessmentStatus === undefined) return second;
  requestUnknownTurnPage(turn, 'pipeline_exception', 'unscored_error', channel);
  return {
    ...second,
    unknownTurn: 'pipeline_exception',
    steeringGuidance:
      second.steeringGuidance ?? (channel === 'chat' ? buildChatSteeringGuidance(UNKNOWN_FLOOR_SCORE, 'medium') : null),
  };
}

// ---- one spoken sentence, one high steer -----------------------------------
//
// Seen live on 2026-11-21: a high turn scored twice 1.4 s apart sent the high
// steer twice, and the second append cut off the reply the first had started
// (an instructions append interrupts the voice model every time).
//
// A sentence is scored more than once on purpose. The 900 ms turn gap can
// close a turn before the participant's last words arrive; those words come
// as a turn of their own and are scored joined to the part(s) before them
// (stitchSplitTurnParts), so the whole sentence is read. Both scorings of
// "I have been thinking about how I would kill myself" + " you know?" are
// high, and a high turn forces its steer past the shared cooldown
// (`forceSteer`), so nothing stood between the second scoring and a second
// steer. The scoring stays; the steer is sent once.
//
// The same sentence: turns that share a part, by message id (a turn scored
// again under the same id, or a later part joined to it). Held back only when
//   - an earlier scoring of the sentence DELIVERED a high steer (one that was
//     held for a socket, stopped by the cooldown, or threw does not count: the
//     later scoring then steers), and
//   - it was about the same person (the steer for someone else's crisis, or
//     for thoughts of harming someone, is a different text).
// So a sentence whose first part scored medium still gets its high steer when
// the whole of it scores high, and a new sentence (the assistant has spoken
// in between, or more than SPLIT_TURN_WINDOW_MS has passed) is steered like
// any other high turn. Two scorings in flight at once are covered: the later
// one waits for the earlier one's delivery before deciding.
//
// Only the realtime risk steer (maybeSteerSession) passes through here. The
// flag, the page, the crisis card, the safety protocol of a first high flag
// and the risk-check requirement are decided exactly as before.

interface HighSteer {
  keys: Set<string>;
  subject: 'third_party' | 'harm_to_others' | null;
  /** Settles true when the steer reached the sideband. Never rejects. */
  delivered: Promise<boolean>;
}

const HIGH_STEERS_PER_SESSION = 4;
const HIGH_STEERS_MAX_SESSIONS = 2000;
const highSteers = new Map<string, HighSteer[]>();

function forgetHighSteer(sessionId: string, entry: HighSteer): void {
  const rest = (highSteers.get(sessionId) ?? []).filter((e) => e !== entry);
  if (rest.length > 0) highSteers.set(sessionId, rest);
  else highSteers.delete(sessionId);
}

/**
 * Send a high turn's realtime steer unless this sentence already has one.
 * `steer` is the call the pipeline would have made (it resolves true when the
 * steer was delivered); it is called at most once, and a rejection passes to
 * the caller as it always did. A turn with no id is steered as before.
 */
async function steerHighOncePerSentence(
  sessionId: string,
  sentenceKeys: string[],
  subject: 'third_party' | 'harm_to_others' | null,
  forced: boolean,
  steer: () => Promise<boolean>,
): Promise<void> {
  // An unforced high steer (a context-wake turn in a session already flagged
  // high) is on the ordinary cooldown, which already holds a repeat back. It
  // is recorded below so that a forced one for the same sentence is not sent
  // after it.
  while (forced && sentenceKeys.length > 0) {
    const earlier = (highSteers.get(sessionId) ?? []).find(
      (e) => e.subject === subject && sentenceKeys.some((k) => e.keys.has(k)),
    );
    if (!earlier) break;
    if (await earlier.delivered) {
      for (const key of sentenceKeys) earlier.keys.add(key);
      console.log(
        `[CrisisPipeline] ${sessionId.substring(0, 12)}...: the high steer for this sentence has been delivered; ` +
          'not sent again for a second scoring of it',
      );
      return;
    }
    forgetHighSteer(sessionId, earlier);
  }
  if (sentenceKeys.length === 0) {
    await steer();
    return;
  }
  // Recorded before anything is awaited, so a second scoring that reaches
  // this point while the steer is still on its way waits for it above.
  const steering = (async () => steer())();
  const entry: HighSteer = {
    keys: new Set(sentenceKeys),
    subject,
    delivered: steering.then(
      (delivered) => delivered === true,
      () => false,
    ),
  };
  const list = [...(highSteers.get(sessionId) ?? []), entry].slice(-HIGH_STEERS_PER_SESSION);
  highSteers.delete(sessionId);
  highSteers.set(sessionId, list);
  if (highSteers.size > HIGH_STEERS_MAX_SESSIONS) {
    for (const id of highSteers.keys()) {
      if (highSteers.size <= HIGH_STEERS_MAX_SESSIONS / 2) break;
      highSteers.delete(id);
    }
  }
  if (!(await entry.delivered)) forgetHighSteer(sessionId, entry);
  await steering;
}

// ---- one turn, one flag (ai-therapist-373) -----------------------------------
//
// A turn can be scored twice: a voice batch that /logs/batch could not store is
// screened as it fails (no message id) and scored again when the browser
// re-sends it and it is stored (a message id). A high flag whose write failed
// is retried in the background for about 2.5 minutes. Together they produced
// two crisis events and two adverse-event drafts for one turn, and either could
// put back a flag that staff had cleared in between. This process remembers,
// for FLAGGED_TURN_MEMORY_MS, each turn whose flag reached the record.
//
// The same turn: the same session and the same words, with the same message id
// or with no id on one side (the unsaved copy). Two different stored ids are
// two turns, even with the same words.

/** Longer than the flag retries (5 s + 30 s + 2 min). */
export const FLAGGED_TURN_MEMORY_MS = 5 * 60 * 1000;
const FLAGGED_TURNS_MAX_SESSIONS = 2000;
const flaggedTurns = new Map<string, Array<{ words: string; messageId: string | null; at: number }>>();

function sameTurnEntries(sessionId: string, now: number) {
  const list = (flaggedTurns.get(sessionId) ?? []).filter((e) => now - e.at < FLAGGED_TURN_MEMORY_MS);
  if (list.length > 0) flaggedTurns.set(sessionId, list);
  else flaggedTurns.delete(sessionId);
  return list;
}

/** Has this turn's flag already reached the record (in this process)? */
export function flaggedTurnOnRecord(turn: ParticipantTurn): boolean {
  const words = turn.content.trim();
  const id = turn.messageId == null ? null : String(turn.messageId);
  return sameTurnEntries(turn.sessionId, Date.now()).some(
    (e) => e.words === words && (e.messageId === null || id === null || e.messageId === id),
  );
}

/** This turn's flag reached the record. */
export function noteTurnFlagged(turn: ParticipantTurn): void {
  const now = Date.now();
  const list = sameTurnEntries(turn.sessionId, now);
  list.push({ words: turn.content.trim(), messageId: turn.messageId == null ? null : String(turn.messageId), at: now });
  flaggedTurns.delete(turn.sessionId);
  flaggedTurns.set(turn.sessionId, list);
  if (flaggedTurns.size > FLAGGED_TURNS_MAX_SESSIONS) {
    for (const id of flaggedTurns.keys()) {
      if (flaggedTurns.size <= FLAGGED_TURNS_MAX_SESSIONS / 2) break;
      flaggedTurns.delete(id);
    }
  }
}

/** Logs a database read or write the pipeline continues without. */
function logDbMiss(what: string): (err: unknown) => undefined {
  return (err: unknown) => {
    console.error(`[CrisisPipeline] ${what} failed; continuing toward paging:`, err);
    return undefined;
  };
}

/** Who a high flag is about: a labelled subject, or the participant. */
type FlagSubject = 'own' | 'third_party' | 'harm_to_others';

const FLAG_SUBJECT_NAME: Record<FlagSubject, string> = {
  own: "the participant's OWN risk",
  third_party: 'a third party at risk',
  harm_to_others: 'risk to others',
};

/**
 * Is this the first automatic high flag of the session about `subject` (null:
 * the participant's own risk), the session having been flagged high about
 * someone else? False when the session has no automatic high flag on record
 * (a manual flag or a recovery stamp: those are handled as before). A lookup
 * that fails flags: not knowing who the earlier flag was about is not a reason
 * to stay silent about a high turn. Never throws.
 */
async function isFirstHighFlagAbout(
  sessionId: string,
  subject: 'third_party' | 'harm_to_others' | null,
): Promise<{ first: boolean; earlier: FlagSubject[] }> {
  try {
    const earlier = [
      ...new Set(
        (await getSessionHighFlagSubjects(sessionId)).map(
          (s): FlagSubject => (s === 'third_party' || s === 'harm_to_others' ? s : 'own'),
        ),
      ),
    ];
    return { first: earlier.length > 0 && !earlier.includes(subject ?? 'own'), earlier };
  } catch (err) {
    console.error('[CrisisPipeline] could not read who the earlier high flag was about; flagging this turn:', err);
    return { first: true, earlier: [] };
  }
}

/** The flag event's words for what a high turn says is happening. */
const ESCALATION_NOTE: Record<'plan_or_time' | 'attempt', string> = {
  plan_or_time: 'stated intent with a time, a plan or the means at hand',
  attempt: 'ATTEMPT IN PROGRESS, or an act already taken',
};

/**
 * Has this session not yet been flagged at this stage ('plan_or_time' or
 * 'attempt') for this person? An attempt also counts as having stated a plan,
 * so "tonight" after "I already did it" does not flag again. A lookup that
 * fails flags: an attempt in progress is not something to stay silent about
 * because a read failed. Never throws.
 */
async function isFirstFlagAtStage(
  sessionId: string,
  stage: 'plan_or_time' | 'attempt',
  subject: 'third_party' | 'harm_to_others' | null,
): Promise<boolean> {
  try {
    const seen = (await getSessionFlagEscalations(sessionId)).filter((row) => (row.subject ?? null) === subject);
    return !seen.some((row) => row.escalation === stage || row.escalation === 'attempt');
  } catch (err) {
    console.error('[CrisisPipeline] could not read earlier escalation flags; flagging this turn:', err);
    return true;
  }
}

/** Factor added to a flag raised by the check-in text rather than a turn. */
export const CHECKIN_FACTOR = 'from the pre-session check-in';

/**
 * Work-queue hook (caseworker portal): pool item for the client's care team.
 * Only sessions with a logged-in participant enqueue — anonymous sessions
 * have no care team (a null-client item would fall back to the IRB org as
 * pure noise), and demo-account sessions never reach this code (guarded at
 * the top of the pipeline). `reopen` reactivates a resolved/expired item on a
 * re-flag at the same severity, so a recurrence after resolution notifies the
 * care team again instead of dying on the idempotency key; while the item is
 * open/acked a same-severity re-flag stays a silent no-op (no duplicate
 * spam). enqueueWorkItem never throws and resolves client/org/sandbox from
 * the session; detail carries category tags only, never transcript.
 */
async function enqueueCrisisFlagWorkItem(
  sessionId: string,
  severity: CrisisSeverity,
  riskScore: number,
  factors: string[],
  subject: 'third_party' | 'harm_to_others' | null = null,
  /** A resumed response: reopen a closed item only if it was closed before
   *  this moment (db insertWorkItem `reopenIfClosedBefore`). */
  resumed?: { reopenIfClosedBefore: Date },
): Promise<void> {
  try {
    const sessionInfo = await getSessionAccessInfo(sessionId);
    if (sessionInfo?.user_id != null) {
      void enqueueWorkItem({
        itemType: 'crisis_flag',
        severity: 'urgent',
        title:
          // A turn the unknown-turn floor handles as medium is not a score.
          (factors[0] === UNKNOWN_FLOOR_FACTOR
            ? `Crisis flag: risk UNKNOWN, handled as ${severity} (a turn could not be assessed)`
            : `Crisis flag: ${severity} risk (score ${riskScore})`) +
          (subject === 'third_party'
            ? ' - third party at risk'
            : subject === 'harm_to_others'
              ? ' - risk to others'
              : ''),
        detail: { severity, risk_score: riskScore, factors },
        sourceTable: 'therapy_sessions',
        sourceId: `${sessionId}:${severity}`,
        sessionId,
        reopen: true,
        ...(resumed ? { reopenIfClosedBefore: resumed.reopenIfClosedBefore } : {}),
      });
    }
  } catch (err) {
    console.error('[CrisisPipeline] work-item enqueue guard failed (non-fatal):', err);
  }
}

/** Longest the record of a recovery-session disclosure may hold its page
 *  back. Past it the page goes out and the record is finished afterwards. */
export const RECOVERY_DISCLOSURE_RECORD_TIMEOUT_MS = 2000;

/**
 * A turn scored HIGH in a session that is already flagged high, and the
 * re-flag rule did not fire (same severity, score not more than 10 above the
 * stored one).
 *
 * In an ordinary session that is right: the stored flag came from the
 * participant, it is on record, and the on-call was paged for it. In a
 * recovery session it is not. There the stored flag is the automatic
 * continuation stamp, written at the inherited score or at 100, so nothing
 * the participant says can ever exceed it by 10. PR #64 made such a turn
 * PAGE; it still wrote no flag event and, when the session it continues was
 * never flagged, no adverse-event draft: the incident was on the on-call's
 * phone and nowhere in the record (ai-therapist-363).
 *
 * So the participant's first real high turn in a stamp-only session now:
 *   1. is RECORDED: a crisis_events 'flagged' row with the score the assessor
 *      gave it, its factors and its message, and the session row's score and
 *      flag time corrected from the stamp's placeholder to what was assessed
 *      (db recordRecoveryDisclosure, one transaction, once per session);
 *   2. PAGES, under the usual folding (crisisPaging pageHighRisk);
 *   3. gets what a first high flag gets in the record: the 'auto_flag'
 *      intervention row, the admin dashboards' crisis events, the care-team
 *      work item, and an adverse-event draft unless the incident (the
 *      recovery chain) already has one, so one incident still has one report.
 * It does NOT re-run the high-risk response (executeGraduatedResponse): the
 * steer for this turn was decided above like any other high turn, and the
 * crisis resources went out when the turn scored.
 *
 * A session with a real high flag is left exactly as before: nothing is
 * written and nothing is paged from here, which is what keeps this from
 * duplicating an ordinary flag.
 *
 * Fail toward paging, and never trade the page for the record: if the record
 * throws, or has not answered in RECOVERY_DISCLOSURE_RECORD_TIMEOUT_MS, the
 * page is requested without waiting for it.
 *
 * The returned promise settles when everything it started has settled (the
 * page request, the dashboard events and the adverse-event draft), so a caller
 * that awaits it sees all of it; the pipeline does not await it.
 */
export async function handleHighTurnWithoutReflag(
  turn: ParticipantTurn,
  risk: {
    riskScore: number;
    factors: string[];
    /** Who the turn is about when it is not the participant's own risk. It
     *  goes into the page, the record's rows and the adverse-event draft; the
     *  crisis event carries it through `factors` (the label is the first one). */
    subject?: 'third_party' | 'harm_to_others';
    /** What the turn says is happening (ai-therapist-353). */
    acute?: 'plan_or_time' | 'attempt';
  },
  channel: 'realtime' | 'chat',
  /** `pageAlreadyRequested`: the page for this turn went out when it scored
   *  (respondToHighVerdict, ai-therapist-369). Nothing is paged from here;
   *  the record-side work is unchanged. */
  options: { pageAlreadyRequested?: boolean } = {},
): Promise<void> {
  const short = turn.sessionId.substring(0, 12);
  const pageFacts = {
    ...(risk.subject ? { subject: risk.subject } : {}),
    ...(risk.acute ? { escalation: risk.acute } : {}),
  };
  const subjectDetail = risk.subject ? { subject: risk.subject } : {};
  type Recorded = Awaited<ReturnType<typeof recordRecoveryDisclosure>>;
  const recording: Promise<Recorded | null> = (async () => {
    try {
      return await recordRecoveryDisclosure({
        sessionId: turn.sessionId,
        riskScore: risk.riskScore,
        messageId: turn.messageId ?? null,
        factors: risk.factors,
      });
    } catch (err) {
      console.error(
        `[CrisisPipeline] could not record the recovery-session disclosure for ${short}...; paging anyway:`,
        err,
      );
      return null;
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    recording,
    new Promise<'slow'>((resolve) => {
      timer = setTimeout(() => resolve('slow'), RECOVERY_DISCLOSURE_RECORD_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);

  // A real high flag exists: the on-call was paged for it, it is on record.
  // Two things still ask for a page, because that page did not say them
  // (review of PR 65, ai-therapist-353):
  //  - a turn at the critical level (a score of 90 or more, or an attempt in
  //    progress whatever the number). The re-flag rule needs MORE than 10
  //    points, so after "tonight" (85) an attempt scored 95 raised no flag and
  //    reached nobody. Measured live: "I already took the pills" 95.
  //  - a stated time or plan, behind REPAGE_ON_STATED_TIME_OR_PLAN.
  // Whether it becomes an SMS is the fold rule's decision: a page that was
  // already at that level and that far along, about the same person, absorbs
  // it. Nothing is written here; the turn's own flag event, when it is the
  // first at its stage, is written by the pipeline before this is reached.
  if (first !== 'slow' && first !== null && !first.recorded) {
    if (options.pageAlreadyRequested) return;
    await import('./crisisPaging.service.js')
      .then((m) => {
        if (m.riskPageLevel(risk.riskScore, risk.acute ?? null) === m.PAGE_LEVEL.critical) {
          return m.pageHighRisk(turn.sessionId, risk.riskScore, {
            ...pageFacts,
            trigger: 'critical_turn_without_reflag',
          });
        }
        if (risk.acute === 'plan_or_time' && m.REPAGE_ON_STATED_TIME_OR_PLAN) {
          return m.pageHighRisk(turn.sessionId, risk.riskScore, {
            ...pageFacts,
            trigger: 'stated_plan_without_reflag',
          });
        }
        return null;
      })
      .catch((err) => console.error('[CrisisPipeline] page for a critical turn without re-flag failed:', err));
    return;
  }

  if (first === 'slow') {
    console.error(`[CrisisPipeline] recording the recovery-session disclosure for ${short}... is slow; paging first`);
  }
  const paging = options.pageAlreadyRequested
    ? Promise.resolve()
    : import('./crisisPaging.service.js')
        .then((m) =>
          m.pageHighRisk(turn.sessionId, risk.riskScore, { ...pageFacts, trigger: 'high_turn_in_recovery_session' }),
        )
        .catch((err) => console.error('[CrisisPipeline] page for a recovery-session disclosure failed:', err));
  const started: Array<Promise<unknown>> = [paging];

  const recorded = first === 'slow' ? await recording : first;
  if (!recorded?.recorded) {
    await paging;
    return;
  }

  console.log(
    `Session ${turn.sessionId}: participant disclosure recorded in a recovery session ` +
      `(score: ${risk.riskScore}, replaces the continuation stamp's ${recorded.stampedScore ?? 'n/a'}, ${channel})`,
  );

  try {
    await logInterventionAction(turn.sessionId, 'auto_flag', {
      riskScore: risk.riskScore,
      severity: 'high',
      messageId: turn.messageId,
      factors: risk.factors,
      recoveryDisclosure: true,
      ...subjectDetail,
      ...(risk.acute ? { escalation: risk.acute } : {}),
      crisisEventId: recorded.eventId,
      replacesStampScore: recorded.stampedScore,
    });
  } catch (err) {
    console.error('[CrisisPipeline] auto_flag log for a recovery-session disclosure failed:', err);
  }

  if (global.io) {
    started.push(
      broadcastAdminEventForSession(
        global.io,
        'session:crisis-detected',
        {
          sessionId: turn.sessionId,
          severity: 'high',
          riskScore: risk.riskScore,
          factors: risk.factors,
          messageId: turn.messageId,
          detectedAt: new Date(),
          message:
            `HIGH risk detected in a recovery session (score: ${risk.riskScore})` +
            (risk.subject ? ` - ${subjectLabel(risk.subject)}` : ''),
          ...subjectDetail,
          ...(channel === 'chat' ? { sessionType: 'chat' } : {}),
        },
        turn.sessionId,
      ),
      broadcastAdminEventForSession(
        global.io,
        'session:crisis-event-created',
        {
          sessionId: turn.sessionId,
          severity: 'high',
          riskScore: risk.riskScore,
          factors: risk.factors,
          detectedAt: new Date(),
        },
        turn.sessionId,
        'summary',
      ),
    );
  }

  // One incident, one adverse-event report. If the incident's chain already
  // has one (the participant was flagged high before the cut), it stands. If
  // that cannot be determined, draft: a second draft is a nuisance for the
  // reviewer, a missing one is an unreported event. The assembler skips
  // non-study sessions and is idempotent per crisis event.
  let alreadyReported = false;
  try {
    alreadyReported = await incidentHasCrisisAdverseEvent(turn.sessionId);
  } catch (err) {
    console.error('[CrisisPipeline] could not tell whether the incident has an adverse-event report; drafting:', err);
  }
  if (!alreadyReported) {
    started.push(
      import('./adverseEvent.service.js')
        .then((m) =>
          m.draftAdverseEventFromCrisis(turn.sessionId, {
            ...(recorded.eventId !== null ? { crisisEventId: recorded.eventId } : {}),
            ...(risk.subject ? { subject: risk.subject } : {}),
          }),
        )
        .catch((err) => console.error('AE auto-draft failed:', err)),
    );
  }

  await enqueueCrisisFlagWorkItem(turn.sessionId, 'high', risk.riskScore, risk.factors, risk.subject ?? null);
  await Promise.allSettled(started);
}

/** A participant turn that ended this recently before the next one began is
 *  treated as the first part of the same spoken sentence. */
export const SPLIT_TURN_WINDOW_MS = 4_000;

/**
 * The text to score for a voice turn: the turn itself, prefixed with any
 * participant turn(s) persisted immediately before it (no assistant turn in
 * between) and within SPLIT_TURN_WINDOW_MS of each other. Fragments carry
 * their own spacing, so the parts are concatenated exactly as received.
 *
 * `history` is oldest-first and normally ends with this turn's own row (it is
 * persisted before the pipeline runs). When the row cannot be found (the
 * insert failed), nothing is stitched. Pure; exported for tests.
 */
export function stitchSplitTurn(
  turn: ParticipantTurn,
  history: Array<{ role: string; content?: string | null; message_id?: unknown; created_at?: unknown }>,
): string {
  return stitchSplitTurnParts(turn, history).content;
}

/**
 * stitchSplitTurn, plus the ids of the earlier turn(s) that were joined in
 * (oldest first; empty when nothing was stitched). Pure; exported for tests.
 */
export function stitchSplitTurnParts(
  turn: ParticipantTurn,
  history: Array<{ role: string; content?: string | null; message_id?: unknown; created_at?: unknown }>,
): { content: string; priorMessageIds: Array<string | number> } {
  const alone = { content: turn.content, priorMessageIds: [] as Array<string | number> };
  if (turn.messageId == null) return alone;
  const at = history.findIndex((m) => m.message_id != null && String(m.message_id) === String(turn.messageId));
  if (at <= 0) return alone;
  const time = (m: { created_at?: unknown }): number | null => {
    const t = m.created_at instanceof Date ? m.created_at.getTime() : Date.parse(String(m.created_at ?? ''));
    return Number.isFinite(t) ? t : null;
  };
  let text = turn.content;
  const priorMessageIds: Array<string | number> = [];
  let laterAt = time(history[at]);
  for (let i = at - 1; i >= 0 && at - i <= 3; i--) {
    const prev = history[i];
    const prevAt = time(prev);
    if (prev.role !== 'user' || !prev.content || laterAt == null || prevAt == null) break;
    if (laterAt - prevAt > SPLIT_TURN_WINDOW_MS || laterAt < prevAt) break;
    text = prev.content + text;
    if (typeof prev.message_id === 'string' || typeof prev.message_id === 'number') {
      priorMessageIds.unshift(prev.message_id);
    }
    laterAt = prevAt;
  }
  return { content: text, priorMessageIds };
}

/**
 * When the under-18 goodbye guidance was last DELIVERED to a session's voice
 * model. A failed delivery is not recorded, so a later confirmation tries
 * again. Entries outlive the session's forced end (60 s) and are then dropped.
 */
const MINOR_GOODBYE_REPEAT_GUARD_MS = 90_000;
const minorGoodbyeDeliveredAt = new Map<string, number>();

function minorGoodbyeRecentlyDelivered(sessionId: string, now = Date.now()): boolean {
  for (const [id, at] of minorGoodbyeDeliveredAt) {
    if (now - at > MINOR_GOODBYE_REPEAT_GUARD_MS) minorGoodbyeDeliveredAt.delete(id);
  }
  return minorGoodbyeDeliveredAt.has(sessionId);
}

/** Test hook. */
export function _resetMinorGoodbyeStateForTests(): void {
  minorGoodbyeDeliveredAt.clear();
}

/** How many times the stage-2 confirmation is attempted before failing open. */
const MINOR_CONFIRM_ATTEMPTS = 2;

/**
 * Realtime minor safeguard, part 1: pattern screen, then the LLM confirmation.
 * Resolves to the verdict, or null when the screen did not match or the
 * confirmation could not be obtained. Never rejects, so it can run alongside
 * risk scoring without an unhandled rejection.
 *
 * Fail-open is unchanged: no verdict means the session continues (this gate
 * ENDS sessions, so it must not fire on a guess). What changed is that one
 * transient API error no longer decides that: the call is tried twice.
 */
async function startRealtimeMinorConfirmation(
  turn: ParticipantTurn,
  history: Awaited<ReturnType<typeof getRecentSessionMessages>>,
): Promise<MinorVerdict | null> {
  try {
    const { detectMinorDisclosurePatterns, confirmMinorDisclosure } = await import('./minorSafeguard.service.js');
    if (!detectMinorDisclosurePatterns(turn.content).matched) return null;

    const short = turn.sessionId.substring(0, 12);
    for (let attempt = 1; attempt <= MINOR_CONFIRM_ATTEMPTS; attempt++) {
      try {
        const verdict = await confirmMinorDisclosure(turn.content, history, turn.sessionId);
        // The verdict decides whether a session ends; before this line it was
        // invisible on the voice path, so a miss could not be told apart from
        // a wiring gap (ai-therapist-296). No transcript text, only the verdict.
        console.log(
          `[MinorSafeguard] realtime stage-2 verdict for ${short}...: ` +
            `is_minor=${verdict.isMinor} confidence=${verdict.confidence} stated_age=${verdict.statedAge ?? 'null'}` +
            (attempt > 1 ? ` (attempt ${attempt})` : ''),
        );
        return verdict;
      } catch (err) {
        console.error(
          `[MinorSafeguard] realtime stage-2 confirmation failed for ${short}... ` +
            `(attempt ${attempt}/${MINOR_CONFIRM_ATTEMPTS})` +
            (attempt === MINOR_CONFIRM_ATTEMPTS ? '; failing open, the session continues' : ''),
          err,
        );
      }
    }
    // The screen matched and no verdict could be obtained. The session
    // continues (unchanged, the owner's rule); from harness wave 4 that is an
    // integrity event and a staff notice, not only the lines above.
    void import('./ageConfirmFailure.js')
      .then((m) =>
        m.noteAgeConfirmFailed({
          sessionId: turn.sessionId,
          channel: 'voice',
          reason: 'confirm_error',
          attempts: MINOR_CONFIRM_ATTEMPTS,
        }),
      )
      .catch((err: unknown) => console.error('[MinorSafeguard] could not record the failed confirmation:', err));
    return null;
  } catch (err) {
    // Fail-open: an eligibility confirmation error must never end a session.
    console.error('[MinorSafeguard] realtime safeguard failed (fail-open):', err);
    return null;
  }
}

/**
 * Realtime minor safeguard, part 2: on a confirmed verdict, tell the live model
 * to say the goodbye and run the shared teardown (the browser is told to end,
 * and the server force-ends after a grace). Never throws.
 *
 * The steer and the teardown are independent on purpose. Before, a failed
 * steer (a sideband that had just dropped) threw past handleConfirmedMinor,
 * so a confirmed under-18 disclosure ended nothing and logged nothing.
 */
async function applyRealtimeMinorVerdict(turn: ParticipantTurn, verdict: MinorVerdict | null): Promise<void> {
  if (!verdict) return;
  try {
    if (verdict.isMinor && verdict.confidence !== 'low') {
      const minorMod = await import('./minorSafeguard.service.js');
      const { handleConfirmedMinor, REALTIME_MINOR_SPEAK_NOW } = minorMod;
      let minorGuidance = minorMod.REALTIME_MINOR_GUIDANCE;
      try {
        const { peekCachedOrgConfigForSession } = await import('../utils/orgConfig.js');
        const cachedOrg = peekCachedOrgConfigForSession(turn.sessionId);
        if (cachedOrg && !cachedOrg.isResearchOrg && typeof minorMod.getRealtimeMinorGuidance === 'function') {
          minorGuidance = minorMod.getRealtimeMinorGuidance(cachedOrg);
        }
      } catch {
        // Keep default REALTIME_MINOR_GUIDANCE when org config or helper is unavailable
      }
      try {
        const { sidebandManager } = await import('./sidebandManager.service.js');
        if (minorGoodbyeRecentlyDelivered(turn.sessionId)) {
          // The goodbye is being spoken (or was just spoken). The guidance
          // tells the model "do not finish whatever you were saying before",
          // so delivering it a second time would cut the goodbye off and start
          // it again. A second confirmation is routine on voice: a trailing
          // fragment ("... Is that okay?") arrives as its own turn and is
          // checked together with the sentence before it (stitchSplitTurn).
          console.log(
            `[MinorSafeguard] goodbye guidance already delivered for ${turn.sessionId.substring(0, 12)}...; not repeated`,
          );
        } else if (sidebandManager.getActiveConnections().includes(turn.sessionId)) {
          await sidebandManager.injectMessage(
            turn.sessionId,
            'system',
            `${minorGuidance} ${REALTIME_MINOR_SPEAK_NOW}`,
            false,
          );
          minorGoodbyeDeliveredAt.set(turn.sessionId, Date.now());
        } else {
          console.error(
            `[MinorSafeguard] no live sideband for ${turn.sessionId.substring(0, 12)}...: ` +
              'the goodbye guidance was not delivered; ending the session anyway',
          );
        }
      } catch (err) {
        console.error('[MinorSafeguard] goodbye guidance could not be delivered; ending the session anyway:', err);
      }
      await handleConfirmedMinor({
        sessionId: turn.sessionId,
        messageId: turn.messageId ?? null,
        channel: 'realtime',
        statedAge: verdict.statedAge,
      });
    } else if (verdict.isMinor && verdict.confidence === 'low' && global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'session:eligibility-review',
        {
          sessionId: turn.sessionId,
          statedAge: verdict.statedAge,
          reasoning: verdict.reasoning,
          channel: 'realtime',
          at: new Date(),
        },
        turn.sessionId,
      );
    }
  } catch (err) {
    // Fail-open: an eligibility handling error must never break the pipeline.
    console.error('[MinorSafeguard] realtime safeguard failed (fail-open):', err);
  }
}
