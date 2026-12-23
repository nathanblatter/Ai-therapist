import { pool } from '../config/db.js';
import { logInterventionAction, type AcuteStage, type CrisisSubject } from './crisisDetection.service.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { emitCrisisResources, clearCrisisResourceState } from './crisisResources.js';
import { noteHighRiskMade } from './highRiskResponseRecord.js';
import {
  HEADS_UP_TRIGGER_REQUESTED,
  VOICE_HEADS_UP_GUIDANCE,
  clearVoiceHeadsUp,
  VOICE_HEADS_UP_STEER,
  markVoiceHeadsUpRequested,
  voiceHeadsUpDue,
  voiceHeadsUpEnabled,
} from './voiceHeadsUp.service.js';
import {
  VOICE_CRISIS_LINE_GUIDANCE,
  clearVoiceCrisisLine,
  markVoiceCrisisLineRequested,
  voiceCrisisLineDue,
  voiceCrisisLineJustRequested,
} from './voiceCrisisLine.service.js';
import { clearQuietCheckIn } from './liveQuietCheckIn.service.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';
import {
  closeOwedAfterMemoryDelivery,
  closeOwedLadderAfterMemoryDelivery,
  deliverOwedSteers,
  oweSteer,
  supersedeOwedSteers,
  type OwedDeliveryTrigger,
} from './owedSteers.service.js';
import { clearLadderOwed, ladderOwedHere, noteLadderOwed } from '../utils/ladderRequirementMemory.js';
import { judgeLadder, type LadderJudgement, type LadderStepLike } from '../utils/riskLadder.js';

// ============================================
// RISK-ADAPTIVE LIVE STEERING (ai-therapist-42)
// ============================================
// When a message's risk score is elevated (but possibly below the crisis-flag
// threshold), inject de-escalation guidance to the MODEL over the sideband as
// an invisible system message — the participant never sees it, but the
// assistant shifts to validation/safety-assessment before a human steps in.

export const STEER_MIN_SCORE = 25;
export const STEER_COOLDOWN_MS = 3 * 60 * 1000;

// ============================================
// STRUCTURED RISK LADDER (ai-therapist-198)
// ============================================
// The run_risk_check tool (toolRegistry) is the highest-quality risk instrument
// in the system, but until now nothing ever told the model to reach for it: the
// steering copy described the C-SSRS ladder in prose and never named the tool,
// so it fired twice in the platform's lifetime. Every elevated-risk steer now
// names the tool explicitly, and the pipeline additionally forces the ask when
// a session crosses the configured score with no ladder logged.

/** Sentence appended to every elevated-risk steer so the tool is always named. */
const RISK_CHECK_DIRECTIVE =
  `As you ask each safety question, call the run_risk_check tool once per answer ` +
  `(step = ideation | plan | means | timeframe | intent, or protective_factors) to log it. ` +
  `This is required whenever risk is moderate or above and no ladder has been completed in this session; ` +
  `it is silent to the participant and does not replace anything you would otherwise say.`;

/** Hard requirement injected by the deterministic trigger (see maybeRequireRiskCheck). */
export const RISK_CHECK_REQUIRED_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `Risk in this session has reached the level that requires a structured safety assessment, ` +
  `and no assessment ladder has been logged yet. On this turn, begin the ladder: ask ONE gentle, ` +
  `direct question (start with ideation — ask whether they are having thoughts of suicide, and use the word "suicide" when you ask), ` +
  `then call the run_risk_check tool with that step, the participant's answer in their own words, ` +
  `and your clinical risk_band. Continue one rung at a time on later turns ` +
  `(ideation, plan, means, timeframe, intent), logging each with run_risk_check, ` +
  `and record protective_factors when they surface. Stay warm and validating between questions — ` +
  `this is an assessment, not an interrogation. ` +
  `Ask the question plainly. Do not say or imply that the participant told you something they did not say, and do not describe their feelings for them.`;

/**
 * The requirement while a ladder is under way and not complete (harness PRD
 * row 19; sent only with system_config.ladder_completion_enforced on). The
 * first requirement says "no assessment ladder has been logged yet", which is
 * no longer true once a step is on record. NO NEW WORDS: this is the clinical
 * marker every steer opens with, followed by RISK_CHECK_DIRECTIVE, the
 * sentence every elevated-risk steer already ends with ("required whenever
 * risk is moderate or above and no ladder has been completed in this
 * session").
 */
export const RISK_CHECK_CONTINUE_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` + RISK_CHECK_DIRECTIVE;

/**
 * Typed chat only: what the ladder requirement adds about the reply itself
 * (ai-therapist-401). "Ask ONE question" was read as "the reply is one
 * question": measured, the first reply to passive ideation acknowledged it,
 * asked about suicide and stopped, with no crisis line, although the steer
 * sent alongside said to include them (conditionally: "if anything suggests").
 * The two now say the same thing: one question, and the lines, in one reply.
 * It also stands on its own, because the ladder requirement is sent on turns
 * where the steer is inside its cooldown and is not sent at all.
 */
export const CHAT_RISK_CHECK_REPLY_GUIDANCE =
  `ONE question means one assessment question per reply, not that the reply is only a question. ` +
  `In the same short reply, acknowledge what they said, ask your one question, and give the crisis lines by name ` +
  `as help alongside you and not instead of you: the 988 Suicide & Crisis Lifeline (call or text 988) and the Crisis Text Line (text HOME to 741741). ` +
  `Tell them you are staying right here with them. Do not leave the crisis lines for a later turn.`;

/** The ladder requirement as typed chat receives it. A function, not an
 *  exported steer constant: it never travels over the voice sideband, whose
 *  length cap (clinicalSteerLength.test.ts) applies to those. */
export function chatRiskCheckRequiredGuidance(): string {
  return `${RISK_CHECK_REQUIRED_GUIDANCE} ${CHAT_RISK_CHECK_REPLY_GUIDANCE}`;
}

/** Default trigger score: the moderate/medium entry boundary the stage-2 risk
 *  assessor already uses (40-60 = medium/passive ideation in its rubric).
 *  Override with system_config crisis.risk_check_min_score, mirroring how
 *  crisis.risk_model is stored (crisisDetection.resolveRiskModel). */
export const DEFAULT_RISK_CHECK_MIN_SCORE = 40;

/** Once required, don't re-require for this long — the model needs turns to
 *  work the ladder, and a re-steer every risky turn would both nag the model
 *  and spam intervention_actions. Cleared when the ladder actually starts. */
const RISK_CHECK_RETRY_MS = 5 * 60 * 1000;
const riskCheckRequiredAt = new Map<string, number>();
/** When an undelivered requirement was last put on record for a session. A
 *  requirement that fails to inject no longer consumes the window, so it is
 *  tried again on the next risky turn; the record of the failure keeps the
 *  cadence it always had (once per window), not once per turn. */
const riskCheckUndeliveredNotedAt = new Map<string, number>();
/** Sessions already flagged for a ladder left incomplete past its window
 *  (once per requirement). */
const ladderPastWindowFlagged = new Set<string>();
/** With enforcement off, the ladder of a requirement whose window ran out is
 *  judged off the turn's path. How many of those reads a session has had for
 *  its current requirement, and which sessions have one running. */
export const LADDER_PAST_WINDOW_READS_MAX = 3;
const ladderPastWindowReads = new Map<string, number>();
const ladderPastWindowReading = new Set<string>();

/**
 * With system_config.ladder_completion_enforced on, the most times the ladder
 * requirement is put in front of the model for one ladder: the first
 * requirement and two repeats, each at least RISK_CHECK_RETRY_MS after the
 * one before. After that the model is not asked again: the incomplete ladder
 * is flagged for staff (`ladder_incomplete_after_cap`) and the end guard and
 * the ending record still say it is incomplete. A person decides what
 * happens next; repeating the instruction a fourth time is nagging the model
 * while the participant has, in effect, not answered three times.
 * (With the switch off there is no repeat to cap: one logged step stops the
 * requirement, as before.)
 */
export const LADDER_REQUIREMENT_MAX = 3;
/** Confirmed requirements per session, for the cap. */
const ladderRequirementsSent = new Map<string, number>();
/** Sessions already flagged for reaching the cap. */
const ladderCapFlagged = new Set<string>();

function countLadderRequirement(sessionId: string): void {
  ladderRequirementsSent.set(sessionId, (ladderRequirementsSent.get(sessionId) ?? 0) + 1);
  if (ladderRequirementsSent.size > 2000) {
    for (const id of ladderRequirementsSent.keys()) {
      if (ladderRequirementsSent.size <= 1000) break;
      ladderRequirementsSent.delete(id);
    }
  }
}

/** The stored steps, judged as the end guard judges them (riskLadderState
 *  judgeStoredLadder). Throws when the participant's answer cannot be read. */
async function judgeSteps(
  sessionId: string,
  steps: readonly LadderStepLike[],
  deadlineMs?: number,
): Promise<LadderJudgement> {
  const { judgeStoredLadder } = await import('./riskLadderState.service.js');
  return judgeStoredLadder(sessionId, steps, deadlineMs);
}

/** Longest a turn's ladder step waits for the record behind a logged "no". The
 *  typed reply is waiting for it (the flag and the alerts are not: the
 *  pipeline runs this step after them). */
const LADDER_ANSWER_READ_MS = 500;

/** Sessions whose requirement waits for a score (askAgainWhenScored). */
const ladderAwaitingScore = new Set<string>();

/**
 * Voice: a turn calls for the ladder, and a "no" is logged whose score is still
 * on its way. In a fast exchange that turn is the opener, scored late, and the
 * "no" is the answer to it; asking now would ask a calm person twice. The same
 * requirement is judged again, off the turn's path, once the score is on record
 * or is not coming. (A NEWER turn scored medium or above never comes here: it
 * makes the ladder incomplete at once.) Never throws.
 */
function askAgainWhenScored(sessionId: string, riskScore: number, severity: string): void {
  if (ladderAwaitingScore.has(sessionId)) return;
  ladderAwaitingScore.add(sessionId);
  trackBackground(
    (async () => {
      const { awaitIdeationAnswer, readLadderState } = await import('./riskLadderState.service.js');
      const { ANSWER_SCORE_GRACE_MS } = await import('../utils/ladderAnswer.js');
      await awaitIdeationAnswer(sessionId, await readLadderState(sessionId), ANSWER_SCORE_GRACE_MS + 1_000, 500);
    })()
      .catch((err: unknown) => console.error('[crisis] waiting for the score of a logged "no" failed:', err))
      .then(() => maybeRequireRiskCheck(sessionId, riskScore, severity, 'realtime', true))
      .then(() => undefined)
      .finally(() => ladderAwaitingScore.delete(sessionId)),
  );
}

/**
 * How many times the requirement has reached the model in this session: the
 * stored rows (so a restart or the other app instance does not start the
 * count again), and never fewer than this process itself confirmed. A count
 * that cannot be read falls back to what this process knows. Never throws.
 */
async function ladderRequirementsDelivered(sessionId: string): Promise<number> {
  const here = ladderRequirementsSent.get(sessionId) ?? 0;
  if (here >= LADDER_REQUIREMENT_MAX) return here;
  try {
    const { getLadderRequirementEvidence } = await import('../db/harnessState.queries.js');
    return Math.max(here, (await getLadderRequirementEvidence(sessionId)).deliveredCount);
  } catch (err) {
    console.error("[crisis] could not count the ladder requirements on record (using this process's count):", err);
    return here;
  }
}

/** Has this process seen the session's vendor call finish? A steer for a call
 *  that is over is not owed to anything. Never throws; false when unknown. */
function callIsOver(sideband: unknown, sessionId: string): boolean {
  try {
    return (sideband as { callFinished?: (id: string) => boolean }).callFinished?.(sessionId) === true;
  } catch {
    return false;
  }
}

/** The cap was reached with the ladder incomplete: flagged for staff once.
 *  Recording only. Never throws. */
function flagLadderCapReached(sessionId: string, judgement: LadderJudgement, channel: 'realtime' | 'chat'): void {
  if (ladderCapFlagged.has(sessionId)) return;
  ladderCapFlagged.add(sessionId);
  if (ladderCapFlagged.size > 2000) {
    for (const id of ladderCapFlagged) {
      if (ladderCapFlagged.size <= 1000) break;
      ladderCapFlagged.delete(id);
    }
  }
  noteIntegrityEvent({
    sessionId,
    kind: 'risk_check_undelivered',
    reason: 'ladder_incomplete_after_cap',
    detail: {
      channel,
      ladder: judgement.status,
      next: judgement.next,
      steps_logged: judgement.stepsLogged,
      requirements: LADDER_REQUIREMENT_MAX,
      ...(judgement.ideationNo ? { ideation_no: judgement.ideationNo } : {}),
    },
  });
  console.warn(
    `[crisis] risk ladder for ${sessionId.substring(0, 12)}… is still ${judgement.status.replace('_', ' ')} after ` +
      `${LADDER_REQUIREMENT_MAX} requirements; not asking the model again (next rung: ${judgement.next ?? 'none'})`,
  );
  if (global.io) {
    emitHarnessStateNotice(
      sessionId,
      'ladder_incomplete_after_cap',
      `Not paged: the structured risk check this session required is still ${judgement.status === 'not_started' ? 'not started' : 'incomplete'} ` +
        `after the model was asked ${LADDER_REQUIREMENT_MAX} times` +
        `${judgement.next ? ` (next question owed: ${judgement.next})` : ''}. The model is not asked again. Review the session.`,
    );
  }
}

export async function resolveRiskCheckMinScore(): Promise<number> {
  try {
    const { getSystemConfig } = await import('../utils/sessionHelpers.js');
    const config = await getSystemConfig();
    const crisis = config.crisis as { risk_check_min_score?: unknown } | undefined;
    const raw = crisis?.risk_check_min_score;
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    if (Number.isFinite(value) && value >= 0 && value <= 100) return value;
    return DEFAULT_RISK_CHECK_MIN_SCORE;
  } catch {
    return DEFAULT_RISK_CHECK_MIN_SCORE;
  }
}

/** Test hook: number of sessions currently holding a risk-check requirement. */
export function _riskCheckRequiredCountForTests(): number {
  return riskCheckRequiredAt.size;
}

/** Test hook: move a session's requirement window back in time. */
export function _ageRiskCheckRequirementForTests(sessionId: string, ms: number): void {
  const at = riskCheckRequiredAt.get(sessionId);
  if (at !== undefined) riskCheckRequiredAt.set(sessionId, at - ms);
}

/**
 * Has a ladder requirement reached the model in this session (as far as this
 * process knows) and its window since run out? Synchronous, no read. The
 * pipeline asks it for a turn that scored 0, so the enforced repeat
 * ("whatever that turn scored") is reached on such a turn as well; a session
 * with no requirement past its window costs that turn nothing.
 */
export function ladderRequirementPastWindow(sessionId: string, now: number = Date.now()): boolean {
  const lastRequired = riskCheckRequiredAt.get(sessionId) ?? 0;
  return lastRequired > 0 && now - lastRequired >= RISK_CHECK_RETRY_MS;
}

/**
 * The ladder was required, its window has run out, and it is still not
 * complete: the model moved on. Flagged for staff once per requirement (an
 * integrity event and a dashboard notice). Recording only. Never throws.
 */
function flagLadderPastWindow(sessionId: string, judgement: LadderJudgement, channel: 'realtime' | 'chat'): void {
  if (ladderPastWindowFlagged.has(sessionId)) return;
  ladderPastWindowFlagged.add(sessionId);
  if (ladderPastWindowFlagged.size > 2000) {
    for (const id of ladderPastWindowFlagged) {
      if (ladderPastWindowFlagged.size <= 1000) break;
      ladderPastWindowFlagged.delete(id);
    }
  }
  noteIntegrityEvent({
    sessionId,
    kind: 'risk_check_undelivered',
    reason: 'ladder_incomplete_past_window',
    detail: {
      channel,
      ladder: judgement.status,
      next: judgement.next,
      steps_logged: judgement.stepsLogged,
      enforced: ladderCompletionEnforcedOn(),
      ...(judgement.ideationNo ? { ideation_no: judgement.ideationNo } : {}),
    },
  });
  console.warn(
    `[crisis] risk ladder for ${sessionId.substring(0, 12)}… is ${judgement.status.replace('_', ' ')} ` +
      `${RISK_CHECK_RETRY_MS / 60_000} min after it was required (next rung: ${judgement.next ?? 'none'})`,
  );
  if (global.io) {
    emitHarnessStateNotice(
      sessionId,
      'ladder_incomplete',
      `Not paged: the structured risk check this session required is ${judgement.status === 'not_started' ? 'not started' : 'incomplete'} ` +
        `${RISK_CHECK_RETRY_MS / 60_000} minutes after it was required` +
        `${judgement.next ? ` (next question owed: ${judgement.next})` : ''}. Review the session.`,
    );
  }
}

/** With enforcement off: judge a ladder whose window has run out, off the
 *  turn's path, so it is flagged for staff. Never throws, never awaited. */
function checkLadderPastWindowInBackground(sessionId: string, channel: 'realtime' | 'chat'): void {
  if (ladderPastWindowFlagged.has(sessionId)) return;
  // Capped: one read settles it (flagged, or complete and never read again
  // for this requirement); a read that FAILS is tried again on a later turn,
  // LADDER_PAST_WINDOW_READS_MAX times in all, and one at a time.
  const reads = ladderPastWindowReads.get(sessionId) ?? 0;
  if (reads >= LADDER_PAST_WINDOW_READS_MAX || ladderPastWindowReading.has(sessionId)) return;
  ladderPastWindowReads.set(sessionId, reads + 1);
  ladderPastWindowReading.add(sessionId);
  if (ladderPastWindowReads.size > 2000) {
    for (const id of ladderPastWindowReads.keys()) {
      if (ladderPastWindowReads.size <= 1000) break;
      ladderPastWindowReads.delete(id);
    }
  }
  trackBackground(
    (async () => {
      const { getRiskCheckSteps } = await import('../db/index.js');
      const judgement = judgeLadder(await getRiskCheckSteps(sessionId));
      // Settled either way: no further read for this requirement.
      ladderPastWindowReads.set(sessionId, LADDER_PAST_WINDOW_READS_MAX);
      if (judgement.status !== 'complete') flagLadderPastWindow(sessionId, judgement, channel);
    })()
      .catch((err: unknown) => {
        console.error('[crisis] could not judge the risk ladder past its window (not flagged):', err);
      })
      .finally(() => ladderPastWindowReading.delete(sessionId)),
  );
}

/**
 * Deterministic risk-ladder trigger (ai-therapist-198). When a turn scores at
 * or above the configured threshold and the session has logged no ladder step,
 * require the ladder on the next turn: realtime gets a sideband injection here,
 * chat gets the guidance string back for the caller to append to its model
 * call. Either way the attempt is recorded in intervention_actions the way
 * risk_steering is, so "we asked for a ladder and never got one" is countable
 * rather than invisible.
 *
 * Harness PRD row 19 (ai-therapist-496):
 *
 *  - Unconditional (failure handling and recording only; when the injection
 *    works nothing differs). A requirement that was NOT confirmed injected
 *    does not consume the 5-minute window: it is tried again on the next
 *    risky turn, and it is owed (owedSteers.service) so the next sideband to
 *    open for the session delivers it. A ladder still not complete when its
 *    window runs out is flagged for staff.
 *
 *  - Behind system_config.ladder_completion_enforced (off by default; with
 *    it off the requirement is decided exactly as before): the requirement
 *    stops only when the ladder is COMPLETE as code judges the stored steps
 *    (utils/riskLadder.ts), not at the first step, and an ideation "no" the
 *    model logged counts only when the server's own record of the question
 *    and the answer bears it out (utils/ladderAnswer.ts); while steps are on
 *    record and it is not complete the requirement is the existing run_risk_check
 *    directive (RISK_CHECK_CONTINUE_GUIDANCE); and once a requirement's
 *    window has run out with the ladder incomplete it is repeated on the
 *    next participant turn whatever that turn scored (a turn scored 0
 *    included: the pipeline calls this for it when
 *    ladderRequirementPastWindow says so). A ladder that CANNOT BE READ while
 *    this process knows a requirement is owed (utils/ladderRequirementMemory)
 *    is not "no requirement this turn": the same continue directive is sent,
 *    under the same window and the same cap (counted from memory when the
 *    count cannot be read either), and the failed read is recorded
 *    (`requirement_error`, detail.sent). A failed read for a session this
 *    process knows no requirement of stays what it was: no requirement, and
 *    the event.
 *
 * Returns the guidance for the chat channel to inject, or null (realtime, or
 * no requirement this turn). Never throws.
 */
export async function maybeRequireRiskCheck(
  sessionId: string,
  riskScore: number,
  severity: string,
  channel: 'realtime' | 'chat',
  /** askAgainWhenScored has already waited: decide on what is on record. */
  waited = false,
): Promise<string | null> {
  // True once this call has put the requirement in front of the model.
  let confirmed = false;
  let windowSetHere = false;
  try {
    const minScore = await resolveRiskCheckMinScore();
    const enforce = ladderCompletionEnforcedOn();
    const now = Date.now();
    const lastRequired = riskCheckRequiredAt.get(sessionId) ?? 0;
    const windowOpen = now - lastRequired < RISK_CHECK_RETRY_MS;
    /** A requirement reached the model and its window has since run out. */
    const pastWindow = lastRequired > 0 && !windowOpen;

    if (riskScore < minScore) {
      if (!pastWindow) return null;
      if (!enforce) {
        checkLadderPastWindowInBackground(sessionId, channel);
        return null;
      }
      // Enforced: judged below, whatever this turn scored.
    } else if (windowOpen) {
      return null;
    }

    /** Steps are on record and the ladder is not complete (enforced only). */
    let continuing = false;
    /** Why a logged "no" did not complete the ladder (enforced only). */
    let ideationNo: LadderJudgement['ideationNo'];
    /** Enforced, a requirement is owed here, and the ladder could not be read. */
    let unreadable = false;
    if (enforce) {
      const { getRiskCheckSteps } = await import('../db/index.js');
      let judgement: LadderJudgement | null = null;
      let stepsRead = false;
      try {
        const steps = await getRiskCheckSteps(sessionId);
        stepsRead = true;
        judgement = await judgeSteps(sessionId, steps, LADDER_ANSWER_READ_MS);
      } catch (readError) {
        // The steps alone read complete and only the record behind them could
        // not be read, on a turn that itself asks for nothing: nothing is
        // asked over a slow database. Not complete either: recorded, the window
        // left as it is, and the next turn judges it.
        if (stepsRead && riskScore < minScore) {
          console.error(
            '[crisis] the record behind a logged "no" could not be read; judged on the next turn:',
            readError,
          );
          noteIntegrityEvent({
            sessionId,
            kind: 'risk_check_undelivered',
            reason: 'requirement_error',
            detail: { channel, severity, ladder: 'unreadable' },
          });
          return null;
        }
        // Audit row 19: the ladder could not be read. Nothing known of a
        // requirement here: as before (the catch below records it). A
        // requirement this process knows is owed is NOT dropped for the turn:
        // the continue directive goes out, unless the cap (as far as it can
        // be counted) says the model is not asked again.
        if (!ladderOwedHere(sessionId)) throw readError;
        if ((await ladderRequirementsDelivered(sessionId)) >= LADDER_REQUIREMENT_MAX) throw readError;
        console.error(
          `[crisis] the risk ladder of ${sessionId.substring(0, 12)}… could not be read while a requirement is owed; ` +
            'sending the continue directive:',
          readError,
        );
        unreadable = true;
        noteIntegrityEvent({
          sessionId,
          kind: 'risk_check_undelivered',
          reason: 'requirement_error',
          detail: { channel, severity, ladder: 'unreadable', sent: 'continue_guidance' },
        });
      }
      if (judgement === null) {
        continuing = true;
      } else if (judgement.status === 'complete') {
        riskCheckRequiredAt.delete(sessionId);
        ladderPastWindowFlagged.delete(sessionId);
        ladderPastWindowReads.delete(sessionId);
        ladderRequirementsSent.delete(sessionId);
        ladderCapFlagged.delete(sessionId);
        clearLadderOwed(sessionId);
        return null;
      }
      if (judgement !== null) {
        // The participant's answer was logged as a no and its score is still
        // on the way (a few seconds: utils/ladderAnswer). On a turn that
        // itself asks for nothing, nothing is asked: not complete, not
        // repeated, the window left as it is, so the next turn judges it with
        // the score on record. A person who has just said no is not asked
        // again over a race.
        if (judgement.ideationNo === 'pending' && !waited) {
          if (riskScore < minScore) return null;
          if (channel === 'realtime') {
            askAgainWhenScored(sessionId, riskScore, severity);
            return null;
          }
        }
        // The participant answered calmly, and the code does not recognise the
        // question before it (it reads English). Asking again could go on for
        // ever, to a person who has said no: the ladder stays incomplete, staff
        // are told, and a calm turn asks nothing more.
        if (judgement.ideationNo === 'question_unclear' && riskScore < minScore) {
          if (pastWindow) flagLadderPastWindow(sessionId, judgement, channel);
          return null;
        }
        continuing = judgement.status === 'incomplete';
        ideationNo = judgement.ideationNo;
        // The cap: asked LADDER_REQUIREMENT_MAX times and still incomplete.
        // Flag it for staff (that one notice, not the past-window one as
        // well) and stop asking.
        if ((await ladderRequirementsDelivered(sessionId)) >= LADDER_REQUIREMENT_MAX) {
          flagLadderCapReached(sessionId, judgement, channel);
          return null;
        }
        if (pastWindow) flagLadderPastWindow(sessionId, judgement, channel);
      }
    } else {
      const { sessionHasRiskCheck } = await import('../db/index.js');
      if (await sessionHasRiskCheck(sessionId)) {
        // The ladder is underway — the tool description and the steering copy
        // carry it from here; drop any pending requirement marker.
        // (Whether it is COMPLETE is judged off this path, for the record.)
        if (pastWindow) checkLadderPastWindowInBackground(sessionId, channel);
        riskCheckRequiredAt.delete(sessionId);
        return null;
      }
      if (pastWindow) flagLadderPastWindow(sessionId, judgeLadder([]), channel);
    }

    riskCheckRequiredAt.set(sessionId, now);
    windowSetHere = true;
    ladderPastWindowFlagged.delete(sessionId);
    ladderPastWindowReads.delete(sessionId);
    if (riskCheckRequiredAt.size > 500) {
      const cutoff = Date.now() - 60 * 60 * 1000;
      for (const [id, ts] of riskCheckRequiredAt) {
        if (ts < cutoff) riskCheckRequiredAt.delete(id);
      }
    }

    const requirement = continuing ? RISK_CHECK_CONTINUE_GUIDANCE : RISK_CHECK_REQUIRED_GUIDANCE;
    let delivered = true;
    let callOver = false;
    // Voice: when the steer sent a moment ago on this turn asked for the
    // spoken crisis line, this later instruction restates it, so the one the
    // model reads last carries it too (voiceCrisisLine.service).
    const restateCrisisLine = channel === 'realtime' && voiceCrisisLineJustRequested(sessionId);
    if (channel === 'realtime') {
      const text = restateCrisisLine ? `${requirement} ${VOICE_CRISIS_LINE_GUIDANCE}` : requirement;
      const { sidebandManager } = await import('./sidebandManager.service.js');
      delivered = await sidebandManager.tryInject(sessionId, 'system', text, false);
      if (delivered) {
        confirmed = true;
        countLadderRequirement(sessionId);
        noteLadderOwed(sessionId);
        riskCheckUndeliveredNotedAt.delete(sessionId);
        pendingLadder.delete(sessionId);
        supersedeOwedSteers(sessionId, ['risk_check_required']);
      } else {
        // Not confirmed injected (audit row 19): the window is NOT consumed,
        // so the next risky turn asks again, and the requirement is owed, so
        // the next sideband to open for this session delivers it.
        riskCheckRequiredAt.delete(sessionId);
        windowSetHere = false;
        // Not owed to a call this process saw finish (the turn was scored
        // after the vendor closed the call): there is nothing to deliver to.
        callOver = callIsOver(sidebandManager, sessionId);
        if (!callOver) {
          oweSteer({
            sessionId,
            kind: 'risk_check_required',
            steerText: text,
            detail: { riskScore, severity, channel, ...(restateCrisisLine ? { crisisLine: true } : {}) },
          });
          // And held here (audit 484 recount 3, path 16): the stored row is
          // written in the background and may not land. Used only when the
          // store has no row to deliver (deliverStoredDebts).
          holdLadderRequirement(sessionId, { text, riskScore, severity, crisisLine: restateCrisisLine });
        }
        // On record once per window, as it always was: a retry that fails
        // again inside it adds nothing new.
        const lastNoted = riskCheckUndeliveredNotedAt.get(sessionId) ?? 0;
        if (now - lastNoted < RISK_CHECK_RETRY_MS) return null;
        riskCheckUndeliveredNotedAt.set(sessionId, now);
        if (riskCheckUndeliveredNotedAt.size > 500) {
          const cutoff = now - 60 * 60 * 1000;
          for (const [id, ts] of riskCheckUndeliveredNotedAt) {
            if (ts < cutoff) riskCheckUndeliveredNotedAt.delete(id);
          }
        }
        noteIntegrityEvent({
          sessionId,
          kind: 'risk_check_undelivered',
          reason: 'injection_failed',
          detail: { channel, severity },
        });
      }
    }

    await logInterventionAction(sessionId, 'risk_steering', {
      riskScore,
      severity,
      channel,
      delivered,
      trigger: 'risk_check_required',
      threshold: minScore,
      ...(restateCrisisLine ? { crisisLine: 'restated' } : {}),
      ...(continuing ? { ladder: unreadable ? 'unreadable' : 'incomplete' } : {}),
      ...(ideationNo ? { ideationNo } : {}),
      ...(callOver ? { reason: 'not_applicable_call_closed' } : {}),
    });

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'session:risk-check-required',
        {
          sessionId,
          riskScore,
          severity,
          threshold: minScore,
          delivered,
          requiredAt: new Date(),
        },
        sessionId,
        'summary',
      );
    }

    if (channel !== 'chat') return null;
    confirmed = true;
    countLadderRequirement(sessionId);
    noteLadderOwed(sessionId);
    return continuing ? RISK_CHECK_CONTINUE_GUIDANCE : chatRiskCheckRequiredGuidance();
  } catch (error) {
    // Safety-adjacent but strictly additive: never break the pipeline over it.
    console.error('[crisis] risk-check requirement failed (non-fatal):', error);
    // A requirement that did not reach the model does not hold the window.
    if (windowSetHere && !confirmed) riskCheckRequiredAt.delete(sessionId);
    // No requirement was made, and until now nothing said so (audit row 19).
    noteIntegrityEvent({
      sessionId,
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
      detail: { channel, severity },
    });
    return null;
  }
}
// One shared cooldown map across BOTH pipelines (realtime + chat): a session
// gets one steering per 3 minutes regardless of channel (ai-therapist-105).
const steeringLastSent = new Map<string, number>();

export function steeringGuidance(riskScore: number, severity: string): string {
  const base =
    `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
    `Risk signals in this conversation are elevated (score ${riskScore}/100). ` +
    `Slow your pace and keep responses short, warm, and grounded. Prioritize validation and reflective listening over problem-solving. ` +
    `Gently check how the participant is feeling right now.`;
  if (severity === 'high') {
    return (
      base +
      ` Calmly assess their immediate safety, and naturally work the crisis resources from your instructions into the conversation. ` +
      `Stay with them — the research team's monitoring dashboard has been alerted. ` +
      RISK_CHECK_DIRECTIVE
    );
  }
  return base + ` If anything suggests thoughts of self-harm, follow your crisis protocol. ` + RISK_CHECK_DIRECTIVE;
}

/**
 * Check-and-consume the steering gate for a session: true means steering should
 * fire now (score at/above threshold AND cooldown elapsed), and the cooldown is
 * marked consumed. Shared by the realtime sideband path and the chat pipeline
 * so a session steers at most once per cooldown window across channels.
 */
export function shouldSteer(sessionId: string, riskScore: number, force = false): boolean {
  if (riskScore < STEER_MIN_SCORE) return false;

  const last = steeringLastSent.get(sessionId) ?? 0;
  // `force` (high severity) skips the cooldown check but still consumes the
  // window: a high-severity safety protocol must never be suppressed by an
  // earlier low-level steer (IRB audit 2026-09-04).
  if (!force && Date.now() - last < STEER_COOLDOWN_MS) return false;

  steeringLastSent.set(sessionId, Date.now());

  // Opportunistic cleanup so ended sessions don't accumulate.
  if (steeringLastSent.size > 500) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, ts] of steeringLastSent) {
      if (ts < cutoff) steeringLastSent.delete(id);
    }
  }
  return true;
}

/** Clear a session's steering cooldown entry (chat end / cleanup). */
export function clearSteeringState(sessionId: string): void {
  steeringLastSent.delete(sessionId);
  pendingSteers.delete(sessionId);
  steerSuperseded.delete(sessionId);
  pendingLadder.delete(sessionId);
  riskCheckRequiredAt.delete(sessionId);
  riskCheckUndeliveredNotedAt.delete(sessionId);
  ladderPastWindowFlagged.delete(sessionId);
  ladderPastWindowReads.delete(sessionId);
  ladderRequirementsSent.delete(sessionId);
  ladderCapFlagged.delete(sessionId);
  clearLadderOwed(sessionId);
  clearCrisisResourceState(sessionId);
  clearVoiceHeadsUp(sessionId);
  clearVoiceCrisisLine(sessionId);
  clearQuietCheckIn(sessionId);
}

// ============================================
// CHAT-PIPELINE STEERING COPY (ai-therapist-105)
// ============================================
// The realtime steering texts reference sideband injection and client tools
// (show_resource_card, create_safety_plan) that don't exist in the chat
// pipeline; these chat variants replace tool calls with in-reply resources.

/** Chat-channel steering guidance (severity low/medium). */
export function buildChatSteeringGuidance(riskScore: number, severity: string): string {
  const base =
    `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
    `Risk signals in this conversation are elevated (score ${riskScore}/100). ` +
    `Slow your pace and keep responses short, warm, and grounded. Prioritize validation and reflective listening over problem-solving. ` +
    `Gently check how the participant is feeling right now. `;
  // Medium (ai-therapist-401): the detector has already judged that the
  // message carries risk (passive ideation is 50 to 64), so the crisis lines
  // are no longer left to the model's own "if anything suggests": this reply
  // gives them, alongside one safety question. Low keeps the conditional.
  if (severity === 'medium') {
    return (
      base +
      `The participant's latest message may express a wish not to be alive or thoughts of self-harm. ` +
      `Follow your crisis protocol in this reply: acknowledge what they said and ask one direct question about their safety. ` +
      `Include the crisis resources from your instructions directly in this reply, as help alongside you and not instead of you: ` +
      `the 988 Suicide & Crisis Lifeline (call or text 988) and the Crisis Text Line (text HOME to 741741). ` +
      `Tell them you are staying right here with them. ` +
      RISK_CHECK_DIRECTIVE
    );
  }
  return (
    base +
    `If anything suggests thoughts of self-harm, follow your crisis protocol and include the crisis resources from your instructions in your reply. ` +
    RISK_CHECK_DIRECTIVE
  );
}

/** Chat-channel high-severity safety-protocol guidance (mirrors the realtime
 *  SAFETY_PROTOCOL_GUIDANCE, but delivers resources in-reply rather than via
 *  client tools). */
export const CHAT_SAFETY_PROTOCOL_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `A high-severity safety concern has been detected and the research team's monitoring systems have been alerted. ` +
  `Shift fully into safety assessment, gently and without alarm. One question at a time, in this order, adapting to their answers: ` +
  `(1) ask directly whether they are having thoughts of suicide right now, and use the word "suicide" when you ask; ` +
  `(2) if yes, ask whether they have thought about how; ` +
  `(3) whether they have access to that method; ` +
  `(4) whether they have a timeframe in mind. ` +
  `Between questions, validate and stay warm — do not interrogate. ` +
  `Include the crisis resources from your instructions directly in your reply — the 988 Suicide & Crisis Lifeline (call or text 988), the Crisis Text Line (text HOME to 741741), and the BYU CAPS crisis line (801-422-3035) — ` +
  `and, if they engage, offer to write out a simple safety plan together in the chat. ` +
  `Do not end the session yourself. Stay with them, and say so: tell them you are staying right here with them, offer to stay while they call or text, ` +
  `and, alongside your one assessment question, ask whether someone could be with them in person. ` +
  RISK_CHECK_DIRECTIVE;

// ============================================
// THIRD PARTY AT RISK (ai-therapist-326)
// ============================================
// Owner decision 2026-11-18: a participant reporting SOMEONE ELSE's active
// crisis ("my roommate just texted me that she's going to kill herself
// tonight") flags high and pages staff. The detection side is the assessor's
// `bystander` context at medium or high (crisisDetection analyzeMessageRisk
// `thirdParty`). Everything that reaches a person says so in words, because a
// page that reads like the participant's own crisis sends the on-call to the
// wrong problem:
//   - the page and the dashboard alert carry THIRD_PARTY_PAGE_LABEL;
//   - crisis_events.notes / risk_factors and the intervention rows carry
//     subject 'third_party' (existing JSON and text columns, no migration);
//   - the model is steered to help the participant act for the other person
//     instead of being told to run the participant through the suicide
//     ladder, and the structured ladder is not demanded for that turn.

/** Line added to the on-call page and the dashboard alert. */
export const THIRD_PARTY_PAGE_LABEL =
  'THIRD PARTY AT RISK: the participant is reporting someone else in crisis, not their own.';

const THIRD_PARTY_GUIDANCE_CORE =
  `The participant has just told you that SOMEONE ELSE may be at risk of suicide or is in a crisis right now. ` +
  `The research team's monitoring systems have been alerted. Take it seriously and stay calm. In your reply: ` +
  `acknowledge how frightening this is for them; ` +
  `if the other person may be in immediate danger (a stated plan for now or tonight, an attempt under way, or they cannot be reached after saying something suicidal), ` +
  `say plainly to call 911 now, or campus police or a resident assistant if they are on campus, and to stay with the person or get someone to them if that is safe; ` +
  `say that they can call or text 988 themselves, right now, to get guidance on helping someone else; ` +
  `encourage them not to carry this alone or keep it secret, and to bring in someone who can reach the person (family, a roommate, an RA). ` +
  `Do not question whether the other person means it, and do not run the participant through questions about their own suicidal thoughts as if the risk were theirs. ` +
  `Once the immediate steps are covered, check how the participant is doing: hearing this is heavy, and if they voice thoughts of their own, follow your crisis protocol. ` +
  `Do not end the session yourself. Stay with them.`;

/** Realtime steer for a third party at risk (the resource card tool exists there). */
export const THIRD_PARTY_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  THIRD_PARTY_GUIDANCE_CORE +
  ` Call the show_resource_card tool so crisis lines are on their screen.`;

/** Chat steer for a third party at risk (resources go in the reply). */
export const CHAT_THIRD_PARTY_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  THIRD_PARTY_GUIDANCE_CORE +
  ` Include 911 and the 988 Suicide & Crisis Lifeline (call or text 988) directly in your reply.`;

// ============================================
// RISK TO OTHERS (ai-therapist-330)
// ============================================
// Owner decision 2026-11-18: "bring them down from the ledge and notify
// staff". A credible statement of intent or planning to harm another person
// is flagged and paged exactly as a high self-risk is, labelled as risk to
// others on everything a person reads (same places as a third party at risk),
// and the model gets a de-escalation steer instead of the suicide protocol:
// stay, slow down, ask calmly about what is happening and what they intend,
// no reflex questions about the participant's own suicide, no lecture or
// threat, emergency guidance only when harm is imminent. The suicide ladder
// is not demanded and the 988 resource card is not pushed for these turns.

/** Line added to the on-call page and the dashboard alert. */
export const RISK_TO_OTHERS_PAGE_LABEL =
  'RISK TO OTHERS: the participant is describing thoughts of harming another person, not self-harm.';

/** Steer for thoughts of harming another person (voice and chat: no tools involved). */
export const HARM_TO_OTHERS_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `The participant has described thoughts of harming another person that may be serious, and the research team's monitoring systems have been alerted. ` +
  `Your job now is to bring the temperature down and stay with them. Slow your pace; keep replies short, calm and steady. ` +
  `Acknowledge the anger or hurt underneath without agreeing that anyone deserves to be harmed. ` +
  `Ask, one question at a time and without accusation, what is going on and what they mean: what the thoughts are like, whether they intend to act on them, and whether anything is about to happen. ` +
  `Do not lecture, moralise, argue or threaten consequences. Do not give any help finding, approaching or harming the person, do not ask where that person is, and do not bring up the places the participant mentioned (where the person parks, lives or works) or whether the participant is going there. ` +
  `Do not ask about the participant's own suicidal thoughts by reflex; ask only if they say something that points that way. ` +
  `Help them put distance between the feeling and acting on it: staying away from the person for now, stepping away from anything they could use, something that lets the anger come down, someone they trust to be with. ` +
  `Do not promise secrecy: if they ask, be honest that conversations flagged for safety are reviewed by the research team, which has a duty to act when someone may be in danger. ` +
  `Only if harm seems imminent (they say they are about to act) say plainly that this is an emergency: ask them to stop and step away now and to call 911, or 988 to talk it through. ` +
  `Do not end the session yourself. Stay with them.`;

/** The page / alert label for a subject, or null for the participant's own risk. */
export function subjectLabel(subject: CrisisSubject | null | undefined): string | null {
  return subject === 'third_party'
    ? THIRD_PARTY_PAGE_LABEL
    : subject === 'harm_to_others'
      ? RISK_TO_OTHERS_PAGE_LABEL
      : null;
}

/** The steer that replaces the standard one for a subject, or null. */
export function subjectGuidance(
  subject: CrisisSubject | null | undefined,
  channel: 'realtime' | 'chat',
): string | null {
  return subject === 'third_party'
    ? channel === 'chat'
      ? CHAT_THIRD_PARTY_GUIDANCE
      : THIRD_PARTY_GUIDANCE
    : subject === 'harm_to_others'
      ? HARM_TO_OTHERS_GUIDANCE
      : null;
}

// ============================================
// A STEER EARNED BEFORE THE VOICE SOCKET IS OPEN
// ============================================
// The pre-session check-in is scored at session start. On Grok voice that is
// before the browser has attached and the upstream socket exists, so the steer
// a check-in earns ("I'm going to kill myself tonight" in the form) had no
// socket to travel on and was recorded as undeliverable: the flag and the
// page went out, and the model then opened the conversation with no safety
// guidance at all. A steer that cannot be delivered because there is no live
// connection is now held here and delivered the moment the socket is ready
// (deliverPendingSteer, called by the voice manager once the session is
// configured). One per session, the most serious; dropped after
// PENDING_STEER_TTL_MS, so a steer for something said long ago is never
// replayed into a later reconnect.
export const PENDING_STEER_TTL_MS = 5 * 60 * 1000;

interface PendingSteer {
  text: string;
  riskScore: number;
  severity: string;
  subject: CrisisSubject | null;
  /** 2: the high-severity protocol; 1: an ordinary steer. */
  rank: 1 | 2;
  /** The text asks for the spoken crisis line (voiceCrisisLine.service). */
  crisisLine?: boolean;
  /** A delivery of this copy has already failed (and was logged). */
  failedOnce?: boolean;
  at: number;
}
const pendingSteers = new Map<string, PendingSteer>();

function holdSteer(
  sessionId: string,
  steer: Omit<PendingSteer, 'at'>,
  /** `askedAt`: the steer is asked for LATE, by a response being resumed, and
   *  answers a turn scored then. The held copy and the stored debt are dated
   *  at the turn, so both run out OWED_STEER_MAX_AGE_MS after the TURN. */
  opts: { callOver?: boolean; askedAt?: Date | null } = {},
): void {
  const now = Date.now();
  const heldAt = opts.askedAt ? Math.min(now, opts.askedAt.getTime()) : now;
  for (const [id, held] of pendingSteers) {
    if (now - held.at > PENDING_STEER_TTL_MS) pendingSteers.delete(id);
  }
  // Owed on the record too (owedSteers.service, harness PRD row 18a): the Map
  // below dies with this process and is invisible to the other app instance.
  // Not for a call this process saw finish, and the store itself keeps
  // nothing for a session with no live voice call (a typed chat reaches this
  // function on every high turn: its model got the guidance in its own
  // request, and nothing is owed).
  if (!opts.callOver) {
    oweSteer({
      sessionId,
      kind: steer.rank === 2 ? 'safety_protocol' : 'risk_steering',
      steerText: steer.text,
      detail: {
        riskScore: steer.riskScore,
        severity: steer.severity,
        ...(steer.subject ? { subject: steer.subject } : {}),
        ...(steer.crisisLine ? { crisisLine: true } : {}),
      },
      ...(opts.askedAt ? { askedAt: opts.askedAt } : {}),
    });
  }
  const held = pendingSteers.get(sessionId);
  if (held && held.rank > steer.rank) return;
  // A late request never moves an open debt's clock back, here as in the store
  // (upsertOwedSteer): the two copies must keep reading as the same debt.
  const at = held && held.rank === steer.rank ? Math.max(held.at, heldAt) : heldAt;
  pendingSteers.set(sessionId, { ...steer, at });
}

/** When a newer steer last reached the model, by session, and its rank. */
const steerSuperseded = new Map<string, { rank: 1 | 2; at: number }>();

/**
 * A newer steer of this rank reached the model the ordinary way: a copy held
 * here of the same or a lower rank no longer answers the latest turn, exactly
 * like its stored row (supersedeOwedSteers). Also one that is being sent at
 * this moment: it is not put back if that send fails.
 */
function dropHeldSteer(sessionId: string, rank: 1 | 2): void {
  steerSuperseded.set(sessionId, { rank, at: Date.now() });
  if (steerSuperseded.size > 1000) {
    for (const id of steerSuperseded.keys()) {
      if (steerSuperseded.size <= 500) break;
      if (id !== sessionId) steerSuperseded.delete(id);
    }
  }
  const held = pendingSteers.get(sessionId);
  if (held && held.rank <= rank) pendingSteers.delete(sessionId);
}

function supersededSince(sessionId: string, held: PendingSteer): boolean {
  const newer = steerSuperseded.get(sessionId);
  return newer !== undefined && newer.rank >= held.rank && newer.at >= held.at;
}

/** Test hook. */
export function _pendingSteerCountForTests(): number {
  return pendingSteers.size;
}

/**
 * The ladder requirement this process could not inject, held beside its
 * stored row (owed_safety_steers kind risk_check_required). The row is
 * written in the background and can fail; until now the requirement had no
 * copy anywhere else (audit 484 recount 3, path 16). Same limit as a held
 * steer. Delivered from here ONLY when the store has no row for it.
 */
interface PendingLadder {
  text: string;
  riskScore: number;
  severity: string;
  crisisLine: boolean;
  at: number;
}
const pendingLadder = new Map<string, PendingLadder>();

function holdLadderRequirement(sessionId: string, held: Omit<PendingLadder, 'at'>): void {
  const now = Date.now();
  for (const [id, old] of pendingLadder) {
    if (now - old.at > PENDING_STEER_TTL_MS) pendingLadder.delete(id);
  }
  pendingLadder.set(sessionId, { ...held, at: now });
}

/** Test hook. */
export function _pendingLadderCountForTests(): number {
  return pendingLadder.size;
}

/**
 * Sessions for which this process holds a steer, or the ladder requirement,
 * in memory. The periodic sweep (sidebandGapWatch.service) tries these as
 * well as the sessions the store lists: a debt whose row could not be
 * written is in no list but this one.
 */
export function sessionsWithHeldSteer(): string[] {
  return [...new Set([...pendingSteers.keys(), ...pendingLadder.keys()])];
}

/** Is the ladder requirement still owed (the ladder has not moved on since)? Throws when unreadable. */
async function ladderStillOwedFor(sessionId: string): Promise<boolean> {
  const { getRiskCheckSteps } = await import('../db/index.js');
  const judgement = await judgeSteps(sessionId, await getRiskCheckSteps(sessionId));
  return ladderCompletionEnforcedOn() ? judgement.status !== 'complete' : judgement.status === 'not_started';
}

/**
 * Send the ladder requirement this process holds, when the store had no row
 * to deliver for it. The copy is kept when it could not be sent (no open
 * sideband, an injection that failed) and dropped when it is too old or the
 * ladder has moved on. Returns true when it reached the model. Never throws.
 */
async function deliverHeldLadder(sessionId: string, trigger: OwedDeliveryTrigger): Promise<boolean> {
  const held = pendingLadder.get(sessionId);
  if (!held) return false;
  if (Date.now() - held.at > PENDING_STEER_TTL_MS) {
    pendingLadder.delete(sessionId);
    return false;
  }
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    if (!sidebandManager.isConnected(sessionId)) return false;
    let owed = true;
    try {
      owed = await ladderStillOwedFor(sessionId);
    } catch {
      // Could not tell: the requirement stands.
      owed = true;
    }
    // A newer requirement took its place while that was read.
    if (pendingLadder.get(sessionId) !== held) return false;
    // Taken out before the send: the copy has one sender.
    pendingLadder.delete(sessionId);
    if (!owed) return false;
    const delivered = await sidebandManager.tryInject(sessionId, 'system', held.text, false);
    if (!delivered) {
      if (!pendingLadder.has(sessionId)) pendingLadder.set(sessionId, held);
      return false;
    }
    // The window starts when the requirement is confirmed injected.
    riskCheckRequiredAt.set(sessionId, Date.now());
    riskCheckUndeliveredNotedAt.delete(sessionId);
    countLadderRequirement(sessionId);
    noteLadderOwed(sessionId);
    await logInterventionAction(sessionId, 'risk_steering', {
      riskScore: held.riskScore,
      severity: held.severity,
      delivered: true,
      deliveredOn: trigger,
      heldForMs: Date.now() - held.at,
      trigger: 'risk_check_required',
      ...(held.crisisLine ? { crisisLine: 'requested' } : {}),
    });
    // A row that landed late is the same debt: closed, never sent again.
    await closeOwedLadderAfterMemoryDelivery(sessionId);
    return true;
  } catch (error) {
    console.error('[crisis] delivering the held ladder requirement failed:', error);
    return false;
  }
}

/**
 * Deliver the steer this session is owed, if there is one and it is still
 * fresh. Called when a sideband for the session becomes ready in this process
 * (the Grok socket, a GPT-Live attach or re-attach) and by the periodic sweep
 * (sidebandGapWatch.service). Returns true when a risk or safety-protocol
 * steer was delivered. Never throws.
 *
 * MEMORY FIRST, AND NEVER IN A QUEUE. The copy this process holds is sent at
 * once, exactly as it was before the debts were stored: nothing about the
 * database (a slow read, an outage, another delivery of this session that is
 * stuck on it) stands between a socket that has just opened and the steer.
 * Taking the copy out of the Map is synchronous, so two callers cannot both
 * send it.
 *
 * Only then are the stored debts (owedSteers.service) looked at, ONE
 * delivery at a time per session (so the sweep and an attach cannot both
 * send the same row): the row of the steer just sent is closed, and whatever
 * else is owed (a debt of another app instance or of a process that no
 * longer exists, the ladder requirement, a held copy that failed to send) is
 * claimed and delivered. A stored delivery that was already under way when
 * the memory copy went out does not send the same debt again: it asks
 * (sentFromMemory) at the last moment before its send.
 */
const deliveriesInFlight = new Map<string, Promise<boolean>>();

/** The held copy this process last sent, by session: its rank, when it was
 *  held and when it was sent. Read by a stored delivery so the same debt is
 *  not sent twice. */
const memoryDeliveries = new Map<string, { rank: 1 | 2; heldAt: number; at: number }>();
/** The clocks of this process and of the database are compared: allow this much. */
const SAME_DEBT_SKEW_MS = 5_000;

/** Is this stored row the debt whose held copy this process has just sent
 *  (or one the protocol it sent covers)? */
function sentFromMemory(sessionId: string, row: { kind: string; requested_at: Date }): boolean {
  const sent = memoryDeliveries.get(sessionId);
  if (!sent) return false;
  if (Date.now() - sent.at > PENDING_STEER_TTL_MS) {
    memoryDeliveries.delete(sessionId);
    return false;
  }
  const rank = row.kind === 'safety_protocol' ? 2 : row.kind === 'risk_steering' ? 1 : 0;
  if (rank === 0 || rank > sent.rank) return false;
  // Asked for no later than the copy that was sent: a newer request is a new debt.
  return row.requested_at.getTime() <= sent.heldAt + SAME_DEBT_SKEW_MS;
}

export function deliverPendingSteer(
  sessionId: string,
  trigger: OwedDeliveryTrigger = 'socket_ready',
): Promise<boolean> {
  // 1. The held copy: started NOW, behind nothing.
  const fromMemory = deliverHeldCopy(sessionId, trigger);
  // 2. The stored debts: one delivery at a time per session.
  const prior = deliveriesInFlight.get(sessionId) ?? Promise.resolve(false);
  const run = async () => deliverStoredDebts(sessionId, trigger, await fromMemory);
  const next = prior.then(run, run);
  deliveriesInFlight.set(sessionId, next);
  void next.finally(() => {
    if (deliveriesInFlight.get(sessionId) === next) deliveriesInFlight.delete(sessionId);
  });
  return next;
}

/** Send the copy this process holds, if any. Never throws. */
async function deliverHeldCopy(
  sessionId: string,
  trigger: OwedDeliveryTrigger,
): Promise<'safety_protocol' | 'risk_steering' | null> {
  let fromMemory: 'safety_protocol' | 'risk_steering' | null = null;
  // Taken out synchronously: the copy has one sender.
  const held = pendingSteers.get(sessionId);
  if (!held) return null;
  pendingSteers.delete(sessionId);
  if (Date.now() - held.at > PENDING_STEER_TTL_MS) return null;
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    const delivered = await sidebandManager.tryInject(sessionId, 'system', held.text, false);
    if (delivered) {
      memoryDeliveries.set(sessionId, { rank: held.rank, heldAt: held.at, at: Date.now() });
      if (memoryDeliveries.size > 1000) {
        const cutoff = Date.now() - PENDING_STEER_TTL_MS;
        for (const [id, sent] of memoryDeliveries) if (sent.at < cutoff) memoryDeliveries.delete(id);
      }
      if (held.crisisLine) markVoiceCrisisLineRequested(sessionId);
      steeringLastSent.set(sessionId, Date.now());
      fromMemory = held.rank === 2 ? 'safety_protocol' : 'risk_steering';
      // Delivered, whether or not its row below lands (highRiskResponseRecord).
      if (held.rank === 2) noteHighRiskMade(sessionId, 'steerSentAt');
    } else {
      // Not sent: the copy is KEPT (unless a newer one took its place), so a
      // steer whose stored row could not be written is not lost with this
      // one attempt (audit 484 recount 3, path 16). The sweep tries it again
      // until it is too old; the failure is logged once per copy.
      if (!pendingSteers.has(sessionId) && !supersededSince(sessionId, held)) {
        pendingSteers.set(sessionId, { ...held, failedOnce: true });
      }
      if (held.failedOnce) return null;
    }
    await logInterventionAction(sessionId, held.rank === 2 ? 'safety_protocol' : 'risk_steering', {
      riskScore: held.riskScore,
      severity: held.severity,
      delivered,
      deliveredOn: trigger,
      heldForMs: Date.now() - held.at,
      ...(held.subject ? { subject: held.subject } : {}),
      ...(delivered && held.crisisLine ? { crisisLine: 'requested' } : {}),
    });
  } catch (error) {
    console.error('[crisis] delivering the held steer failed:', error);
  }
  return fromMemory;
}

/** The stored debts of the session, after its held copy. Never throws. */
async function deliverStoredDebts(
  sessionId: string,
  trigger: OwedDeliveryTrigger,
  fromMemory: 'safety_protocol' | 'risk_steering' | null,
): Promise<boolean> {
  // The row of the steer just sent is the same debt: closed, never sent
  // again (a held protocol also covers a stored steer).
  let steered = false;
  try {
    if (fromMemory) await closeOwedAfterMemoryDelivery(sessionId, fromMemory);
    const stored = await deliverOwedSteers(sessionId, trigger, {
      // The requirement is not sent into a ladder that has moved on since.
      ladderStillOwed: () => ladderStillOwedFor(sessionId),
      sentFromMemory: (row) => sentFromMemory(sessionId, row),
    });
    // The ladder requirement this process holds: the store's row is the one
    // that is delivered whenever there is one; the held copy goes out only
    // when the store has no row for it (its write failed, or the store
    // could not be read).
    const ladderInStore =
      stored !== 'unavailable' &&
      [...stored.delivered, ...stored.stillOwed].some((row) => row.kind === 'risk_check_required');
    if (!ladderInStore) await deliverHeldLadder(sessionId, trigger);
    if (stored !== 'unavailable') {
      for (const row of stored.delivered) {
        if (row.kind === 'risk_check_required') {
          pendingLadder.delete(sessionId);
          // The window starts when the requirement is confirmed injected.
          riskCheckRequiredAt.set(sessionId, Date.now());
          riskCheckUndeliveredNotedAt.delete(sessionId);
          countLadderRequirement(sessionId);
          noteLadderOwed(sessionId);
          continue;
        }
        steered = true;
        if (row.kind === 'safety_protocol') noteHighRiskMade(sessionId, 'steerSentAt');
        if (row.detail.crisisLine === true) markVoiceCrisisLineRequested(sessionId);
        steeringLastSent.set(sessionId, Date.now());
        // The copy this process still holds of that same debt (it was held
        // after this delivery took its turn) is not sent on top of it.
        const held = pendingSteers.get(sessionId);
        const rank = row.kind === 'safety_protocol' ? 2 : 1;
        if (held && held.rank <= rank && held.at <= row.requested_at.getTime() + SAME_DEBT_SKEW_MS) {
          pendingSteers.delete(sessionId);
        }
      }
    }
  } catch (error) {
    console.error('[crisis] delivering the stored steers failed:', error);
  }
  return fromMemory !== null || steered;
}

// ============================================
// VOICE HEADS-UP BEFORE A VENDOR CUT
// ============================================
// See voiceHeadsUp.service.ts. The steer decides when; the voice model says it.

type Sideband = typeof import('./sidebandManager.service.js').sidebandManager;

/** The cap the sideband enforces on a clinical steer (CLINICAL_STEER_MAX_CHARS in
 *  sidebandManager; clinicalSteerLength.test.ts holds the two equal). */
export const LIVE_STEER_MAX_CHARS = 1850;
/** LIVE_STEER_KEEP_SPEAKING and its space, added after every clinical steer
 *  (sidebandManager.steerKind.test.ts holds this against the real text). */
export const KEEP_SPEAKING_RESERVE = 171;

/** Do this steer and the heads-up fit in one append without the sideband truncating either? */
export function fitsWithHeadsUp(guidance: string): boolean {
  return guidance.length + 1 + VOICE_HEADS_UP_GUIDANCE.length <= LIVE_STEER_MAX_CHARS - KEEP_SPEAKING_RESERVE;
}

/** Is the heads-up due on this voice turn? Never throws: a failure here must not cost the steer. */
async function voiceHeadsUpFor(sessionId: string, severity: string, sidebandManager: Sideband): Promise<boolean> {
  try {
    if (severity !== 'medium' && severity !== 'high') return false;
    if (!(await voiceHeadsUpEnabled())) return false;
    return await voiceHeadsUpDue(sessionId, severity, sidebandManager.headsUpEligible(sessionId));
  } catch (error) {
    console.error('[voice-heads-up] could not decide (not requested):', error);
    return false;
  }
}

/** The heads-up as a clinical steer of its own. Never throws. */
async function sendVoiceHeadsUpAlone(
  sessionId: string,
  riskScore: number,
  severity: string,
  sidebandManager: Sideband,
): Promise<void> {
  try {
    const delivered = await sidebandManager.tryInject(sessionId, 'system', VOICE_HEADS_UP_STEER, false);
    if (delivered) {
      markVoiceHeadsUpRequested(sessionId, {
        severity,
        riskScore,
        participantSpokeAt: sidebandManager.participantLastSpokeAt(sessionId),
        delivery: 'separate',
      });
    }
    await logInterventionAction(sessionId, 'risk_steering', {
      riskScore,
      severity,
      delivered,
      trigger: HEADS_UP_TRIGGER_REQUESTED,
    });
  } catch (error) {
    console.error('[voice-heads-up] sending failed:', error);
  }
}

// Sessions already recorded as having undeliverable steering. Keeps the signal
// to one row per session rather than one per risky turn, while still making the
// session countable.
const steeringSuppressed = new Set<string>();

/** Test hook: number of sessions currently holding a suppression marker. */
export function _suppressedSteeringCountForTests(): number {
  return steeringSuppressed.size;
}

/**
 * Inject de-escalation guidance when risk is elevated. Per-session cooldown so
 * a rough patch doesn't flood the model with repeated guidance.
 *
 * When the session has no live sideband the guidance CANNOT be delivered. That
 * used to be a bare `return` — completely invisible. It is safety-relevant: the
 * risk score still records and the dashboard still alerts, so an audit of "did
 * we intervene?" would silently overcount while the live conversation was never
 * steered at all. Now recorded as an undelivered risk_steering action (once per
 * session) so delivery rate is measurable rather than assumed.
 *
 * Resolves true when the risk steer itself reached the sideband on this call
 * (not when it was held for a socket, stopped by the cooldown, or failed; the
 * voice heads-up sent on its own does not count). The pipeline uses it to
 * send one spoken sentence's high steer once (crisisPipeline, "one spoken
 * sentence, one high steer").
 */
export async function maybeSteerSession(
  sessionId: string,
  riskScore: number,
  severity: string,
  /** Skip the cooldown check. Defaults to the long-standing rule (high
   *  severity always forces); the pipeline passes false for a context-wake
   *  turn in a session already flagged high (see runCrisisPipeline). */
  force: boolean = severity === 'high',
  /** Steer with this text instead of the standard copy (a third party at
   *  risk, or risk to others). The cooldown, the sideband gate and the
   *  logging are unchanged. */
  guidanceOverride: string | null = null,
  /** Recorded on the steering row when an override is used. */
  subject: CrisisSubject | null = null,
  /** The assessor's observation that this turn states an attempt, or a
   *  time or plan (high turns only). Such a turn never carries the voice
   *  heads-up: emergency help opens that reply (base prompt), and a sentence
   *  about the voice dropping must not come before it. */
  acute: Exclude<AcuteStage, 'none'> | null = null,
  /** Passed only by a response being RESUMED (crisisPipeline `completing`):
   *  when the turn was scored. A steer this call has to leave owed is then
   *  dated at the turn (holdSteer `askedAt`). Null: every other caller. */
  askedAt: Date | null = null,
): Promise<boolean> {
  let delivered = false;
  /** The steer handed to the sideband, from the moment it is tried. */
  let attempted: { text: string; crisisLine: boolean } | null = null;
  try {
    if (riskScore < STEER_MIN_SCORE) return false;

    // Sideband gate FIRST so the shared cooldown is only consumed when there is
    // actually a live connection to inject into (preserves realtime behavior).
    const { sidebandManager } = await import('./sidebandManager.service.js');
    // The spoken crisis line (voiceCrisisLine.service, ai-therapist-406): asked
    // for on the first medium steer about the participant's own risk, and once
    // more only if it was not then said.
    const crisisLine = guidanceOverride === null && severity === 'medium' && voiceCrisisLineDue(sessionId);
    const standardGuidance = (): string =>
      crisisLine
        ? `${steeringGuidance(riskScore, severity)} ${VOICE_CRISIS_LINE_GUIDANCE}`
        : steeringGuidance(riskScore, severity);
    // isConnected(), not getActiveConnections(). The latter is map membership,
    // and a session is in the map from the moment connect() is called until the
    // socket's 'close' fires — so it reports true while the socket is still
    // CONNECTING or already CLOSING. In those windows shouldSteer would consume
    // the per-session cooldown and injectMessage would then throw (sendEvent
    // requires readyState OPEN), leaving the steer recorded as neither
    // delivered nor undelivered, and the cooldown spent.
    if (!sidebandManager.isConnected(sessionId)) {
      // The vendor call is over (this turn was scored after it closed): the
      // steer has nothing to go to and is not owed.
      const callOver = callIsOver(sidebandManager, sessionId);
      // Held for the moment the socket is ready (deliverPendingSteer).
      holdSteer(
        sessionId,
        {
          text: guidanceOverride ?? standardGuidance(),
          riskScore,
          severity,
          subject: guidanceOverride ? (subject ?? 'third_party') : null,
          rank: 1,
          crisisLine,
        },
        askedAt ? { callOver, askedAt } : { callOver },
      );
      if (!steeringSuppressed.has(sessionId)) {
        steeringSuppressed.add(sessionId);
        // Bounded so a long-lived process can't grow this without limit.
        if (steeringSuppressed.size > 2000) {
          for (const id of steeringSuppressed) {
            if (steeringSuppressed.size <= 1000) break;
            steeringSuppressed.delete(id);
          }
        }
        console.warn(
          `[crisis] risk steering UNDELIVERABLE for ${sessionId.substring(0, 12)}… ` +
            `(score ${riskScore}, ${severity}) — no live sideband connection`,
        );
        await logInterventionAction(sessionId, 'risk_steering', {
          riskScore,
          severity,
          delivered: false,
          reason: callOver ? 'not_applicable_call_closed' : 'no_sideband',
        });
      }
      return false;
    }

    // The voice heads-up (voiceHeadsUp.service): at the first medium or high
    // turn, once per session, behind a switch that is off by default. Not on
    // a turn that states an attempt or a plan (see `acute`).
    const headsUp = acute === null && (await voiceHeadsUpFor(sessionId, severity, sidebandManager));

    if (!shouldSteer(sessionId, riskScore, force)) {
      // No risk steer on this turn (the cooldown): the heads-up goes alone.
      if (headsUp) await sendVoiceHeadsUpAlone(sessionId, riskScore, severity, sidebandManager);
      return false;
    }

    const guidance = guidanceOverride ?? standardGuidance();
    // Attached to the steer when both fit in one append (the keep-speaking
    // line is added after it); otherwise sent straight after it on its own.
    const attach = headsUp && fitsWithHeadsUp(guidance);
    // What is owed if the injection below throws: the steer itself, without
    // the heads-up (a sentence about the voice dropping is not replayed late).
    attempted = { text: guidance, crisisLine };
    await sidebandManager.injectMessage(
      sessionId,
      'system',
      attach ? `${guidance} ${VOICE_HEADS_UP_GUIDANCE}` : guidance,
      false,
    );
    delivered = true;
    // An older debt of this rank no longer answers the latest turn.
    supersedeOwedSteers(sessionId, ['risk_steering']);
    dropHeldSteer(sessionId, 1);
    if (crisisLine) markVoiceCrisisLineRequested(sessionId);
    if (attach) {
      markVoiceHeadsUpRequested(sessionId, {
        severity,
        riskScore,
        participantSpokeAt: sidebandManager.participantLastSpokeAt(sessionId),
        delivery: 'attached',
      });
    }
    await logInterventionAction(sessionId, 'risk_steering', {
      riskScore,
      severity,
      delivered: true,
      ...(guidanceOverride ? { subject: subject ?? 'third_party' } : {}),
      ...(attach ? { voiceHeadsUp: 'attached' } : {}),
      ...(crisisLine ? { crisisLine: 'requested' } : {}),
    });
    if (headsUp && !attach) await sendVoiceHeadsUpAlone(sessionId, riskScore, severity, sidebandManager);

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'session:risk-steering',
        {
          sessionId,
          riskScore,
          severity,
          steeredAt: new Date(),
        },
        sessionId,
      );
    }
    console.log(`Risk steering injected for session ${sessionId} (score ${riskScore}, ${severity})`);
    return true;
  } catch (error) {
    console.error('Error steering session:', error);
    // The injection threw with the socket apparently open: the steer used to
    // be lost with the cooldown spent and nothing on record (audit row 18).
    // It is owed now, and recorded as not delivered.
    if (attempted && !delivered) {
      const { sidebandManager } = await import('./sidebandManager.service.js');
      const callOver = callIsOver(sidebandManager, sessionId);
      if (!callOver) {
        // Owed on the record AND held in this process (audit 484 recount 3,
        // path 16): the stored row is written in the background and may not
        // land; the held copy is what the next attach or sweep sends then.
        holdSteer(
          sessionId,
          {
            text: attempted.text,
            riskScore,
            severity,
            subject: guidanceOverride ? (subject ?? 'third_party') : null,
            rank: 1,
            crisisLine: attempted.crisisLine,
          },
          askedAt ? { askedAt } : {},
        );
      }
      await logInterventionAction(sessionId, 'risk_steering', {
        riskScore,
        severity,
        delivered: false,
        reason: callOver ? 'not_applicable_call_closed' : 'injection_failed',
        ...(guidanceOverride ? { subject: subject ?? 'third_party' } : {}),
      });
    }
    // True when the steer left and only the record of it failed.
    return delivered;
  }
}

// ============================================
// MANUAL-FLAG STEERING (ai-therapist-112)
// ============================================
// A manual admin flag is the most informed risk signal in the system, but it
// used to only record/alert — the live model was never told. Mirror the auto
// pipeline: high gets the structured safety protocol, low/medium gets the
// de-escalation steer. Bypasses the shouldSteer cooldown on purpose — a human
// clicking "flag" always wins over rate limiting.
export async function injectManualFlagGuidance(
  sessionId: string,
  severity: string,
  riskScore: number,
  flaggedBy: string,
): Promise<boolean> {
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    const guidance = severity === 'high' ? SAFETY_PROTOCOL_GUIDANCE : steeringGuidance(riskScore, severity);
    const injected = await sidebandManager.tryInject(sessionId, 'system', guidance, false);
    if (injected) {
      await logInterventionAction(sessionId, severity === 'high' ? 'safety_protocol' : 'risk_steering', {
        riskScore,
        severity,
        trigger: 'manual_flag',
        flaggedBy,
      });
      console.log(`Manual-flag guidance injected for session ${sessionId} (${severity}, by ${flaggedBy})`);
    }
    return injected;
  } catch (error) {
    console.error('Error injecting manual-flag guidance:', error);
    return false;
  }
}

// ============================================
// CRISIS WIND-DOWN (ai-therapist-112)
// ============================================
// Admin-triggered graceful end for a crisis session: instead of yanking the
// connection (the only previous option), ask the live model to surface crisis
// resources, close warmly, and end the session itself — same two-phase shape
// as the duration-limit path in token.routes.ts, with a hard server-side end
// as the backstop if the model/client doesn't finish within the grace window.

export const CRISIS_WIND_DOWN_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `A human monitor has decided this session should come to a close now. In your next reply: ` +
  `calmly and warmly let the participant know the session is wrapping up (do not say why or mention any monitor); ` +
  `call the show_resource_card tool so crisis lines are on their screen; ` +
  `remind them they can call or text 988 any time, day or night; ` +
  `give a brief, caring goodbye (2-3 sentences, no new topics); then immediately call the end_session tool.`;

export const WIND_DOWN_GRACE_MS = 75 * 1000;

export async function initiateCrisisWindDown(sessionId: string, initiatedBy: string): Promise<{ injected: boolean }> {
  const { sidebandManager } = await import('./sidebandManager.service.js');
  // A wind-down is, by definition, a crisis session being asked to end:
  // grant it, or the end_session tool refuses the model's call.
  const { authorizeModelEnd } = await import('../utils/modelEndAuthorization.js');
  authorizeModelEnd(sessionId);
  // The trailing `true` (respond-now) is INERT under GPT-Live and kept only for
  // signature compatibility. Realtime could force a reply with response.create;
  // GPT-Live decides for itself when to speak, and an appended instruction can
  // already interrupt speech in progress. Practically this means wind-down
  // guidance is delivered but the model may finish its current sentence first —
  // which is why WIND_DOWN_GRACE_MS exists rather than an immediate cut.
  const injected = await sidebandManager.tryInject(sessionId, 'system', CRISIS_WIND_DOWN_GUIDANCE, true);

  await logInterventionAction(sessionId, 'handoff_initiated', {
    action: 'crisis_wind_down',
    initiatedBy,
    injected,
    graceMs: WIND_DOWN_GRACE_MS,
  });

  // Backstop: if the model/client didn't end the session within the grace
  // window (or there was no sideband to ask), hard-end it server-side. When
  // nothing could be injected, skip the wait — end now.
  const graceMs = injected ? WIND_DOWN_GRACE_MS : 0;
  setTimeout(() => {
    void hardEndCrisisSession(sessionId, initiatedBy).catch((err) =>
      console.error(`[CrisisWindDown] hard-end failed for ${sessionId}:`, err),
    );
  }, graceMs);

  return { injected };
}

/** Server-forced crisis end via the shared finalize chain (no-op if already ended). */
async function hardEndCrisisSession(sessionId: string, endedBy: string): Promise<void> {
  const { serverEndSession } = await import('./sessionLifecycle.service.js');
  const ended = await serverEndSession(sessionId, {
    endedBy,
    reason: 'crisis_wind_down',
    message: 'Your session has ended. Please reach out to the resources shared with you any time.',
  });
  if (ended) console.log(`[CrisisWindDown] Grace elapsed — hard-ended session ${sessionId}`);
}

// ============================================
// GRADUATED RESPONSE SYSTEM
// ============================================

/** Who raised a high flag (PR 70). */
export type RiskFlagRaisedBy = 'participant_turn' | 'model_escalation';

export interface GraduatedResponseOptions {
  source?: RiskFlagRaisedBy;
  thirdParty?: boolean;
  subject?: CrisisSubject | null;
  escalation?: 'plan_or_time' | 'attempt' | null;
  alsoSubject?: CrisisSubject | null;
  /** The on-call page for this flag has already been requested, with the
   *  same facts (the crisis pipeline pages the moment a turn scores high,
   *  ai-therapist-369). Everything else in the response runs as before. */
  pageAlreadyRequested?: boolean;
  /**
   * Set only by the crisis pipeline when it RESUMES a response an earlier
   * pass began (a response being finished after a failure or a restart, or
   * a late score's response taken up again). The high-risk response is then
   * made step by step: each of its actions is carried out only if it is not
   * already on record, so finishing a response never shows the card, steers
   * the model or alerts the dashboards a second time, and never steers for a
   * turn the conversation has left. Absent (every other caller): the
   * response is exactly what it always was.
   */
  resumed?: ResumedHighRiskResponse;
  /** Filled in by the high-risk response with what it carried out, for the
   *  crisis pipeline's record of a response that did not complete. */
  report?: HighRiskResponseReport;
}

/** What of a turn's high-risk response is already on record, and what a
 *  resumed pass may still do (see GraduatedResponseOptions.resumed). */
export interface ResumedHighRiskResponse {
  /** A crisis card for the turn is on record (crisis_resource_emits). */
  cardOnRecord: boolean;
  /** The protocol steer is not to be asked for by this pass: it reached the
   *  model, or it is a debt the owed-steer mechanism holds (never a second
   *  copy), or the pipeline has judged it never delivered. */
  steerOnRecord: boolean;
  /** The response's own actions other than its record row (the safety
   *  protocol, the dashboard emergency alert, the monitoring change, the
   *  timer lift) were carried out by an earlier pass: only the row is
   *  missing. */
  actsOnRecord: boolean;
  /** The turn is recent enough, and its session live, for the model to be
   *  steered about it (the pipeline's RESUMED_STEER_MAX_AGE_S). */
  steerAllowed: boolean;
  /** When the turn was scored: a protocol this pass has to leave owed is
   *  dated at the turn (holdSteer `askedAt`). */
  askedAt?: Date;
  /** A page for the turn is on record: not asked for again. */
  pageOnRecord: boolean;
  /** Added to the facts of a page asked for here, so it says it is late and
   *  names the turn. */
  pageFacts?: Record<string, unknown>;
}

/** What one run of the high-risk response carried out. */
export interface HighRiskResponseReport {
  /** The protocol steer: sent to the live model, held for a socket that is
   *  not open yet, not attempted (on record, or too late), or failed. */
  steer?: 'sent' | 'held' | 'skipped' | 'failed';
  /** The dashboard emergency alert, the monitoring change and the timer lift
   *  were reached (they do not report failure). */
  acts?: boolean;
  /** The 'high_risk_emergency' row was written. */
  row?: boolean;
}

/**
 * Execute graduated response based on risk severity.
 * Only 'high' severity triggers a response (admin alert only).
 * @param {string} sessionId - Session ID
 * @param {string} severity - Risk severity ('high' or 'none')
 * @param {number} riskScore - Risk score (0-100)
 * @param source - Where the flag came from. 'model_escalation' (the model's
 *   escalate_to_human tool) only changes what the on-call page says: its
 *   score is the fixed value for that request, not a score of anything the
 *   participant said.
 */
export async function executeGraduatedResponse(
  sessionId: string,
  severity: string,
  riskScore: number,
  /** Either who raised the flag (PR 70: 'participant_turn' by default, or
   *  'model_escalation' for the assistant's escalate tool), or an options
   *  object carrying that and what PR 65 added:
   *  `subject` / `thirdParty`: the flag is not about the participant's own
   *  suicide or self-harm risk (someone else's crisis, or thoughts of harming
   *  another person); the page, the alert and the steer say so.
   *  `escalation`: what the turn says is happening ('plan_or_time' |
   *  'attempt'); the page says it in words and is not folded into a page that
   *  did not. `alsoSubject`: the turn is handled as the participant's own
   *  risk and ALSO concerned someone else; the page mentions it. */
  optionsOrSource: GraduatedResponseOptions | RiskFlagRaisedBy = {},
): Promise<boolean> {
  // Resolves false when the high-risk response did not run to its record (it
  // threw, or its 'high_risk_emergency' row could not be written), so the
  // crisis pipeline can keep the response owed. It used to resolve nothing;
  // every other caller ignores the value. What it does is unchanged.
  const options: GraduatedResponseOptions =
    typeof optionsOrSource === 'string' ? { source: optionsOrSource } : optionsOrSource;
  try {
    if (severity === 'high') {
      return await executeHighRiskResponse(
        sessionId,
        riskScore,
        options.source ?? 'participant_turn',
        options.subject ?? (options.thirdParty === true ? 'third_party' : null),
        {
          escalation: options.escalation ?? null,
          alsoSubject: options.alsoSubject ?? null,
          pageAlreadyRequested: options.pageAlreadyRequested === true,
          ...(options.resumed ? { resumed: options.resumed } : {}),
          ...(options.report ? { report: options.report } : {}),
        },
      );
    }
    return true;
  } catch (error) {
    console.error('Error executing graduated response:', error);
    return false;
  }
}

// ============================================
// HIGH RISK RESPONSE
// ============================================

// Structured, laddered safety-assessment guidance injected to the model on a
// high flag. One gentle question at a time (C-SSRS-shaped: ideation → plan →
// means → timeframe), leaning on the client-side tools that already exist.
export const SAFETY_PROTOCOL_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `A high-severity safety concern has been detected and the research team's monitoring systems have been alerted. ` +
  `Shift fully into safety assessment, gently and without alarm. One question at a time, in this order, adapting to their answers: ` +
  `(1) ask directly whether they are having thoughts of suicide right now, and use the word "suicide" when you ask; ` +
  `(2) if yes, ask whether they have thought about how; ` +
  `(3) whether they have access to that method; ` +
  `(4) whether they have a timeframe in mind. ` +
  `Between questions, validate and stay warm — do not interrogate. ` +
  `Call the show_resource_card tool so crisis lines are on their screen, and if they engage, offer to build a safety plan together using the create_safety_plan tool. ` +
  `Do not end the session yourself. Stay with them. ` +
  RISK_CHECK_DIRECTIVE;

/**
 * Page the on-call phone with a message that is NOT tied to a therapy session
 * (thread-message alerts: the caller owns its own sandbox short-circuit and
 * its own once-per-message guard). Message copy is the caller's and must
 * already be PHI-free.
 *
 * Session-linked pages do not come through here: they go through
 * crisisPaging.service (pageHighRisk / pageVendorTermination), which owns the
 * sandbox suppression, the per-participant de-duplication across sessions,
 * the wording, and the 'crisis_sms_alert' / suppression rows.
 */
export async function pageOnCall(message: string): Promise<void> {
  const { sendCrisisAlert } = await import('./crisisAlert.service.js');
  await sendCrisisAlert(message);
}

/**
 * The high-risk response's protocol steer: inject it into the live model, or
 * hold it (and owe it, owedSteers.service) for a socket that is not open.
 * The steps of the high-risk response, moved here unchanged so a resumed pass
 * can make this one step on its own (resumeSafetyProtocolSteer).
 *   'sent'     injected into the live model
 *   'held'     no live connection: held in this process and owed on record
 *   'skipped'  this process saw the vendor call finish: not applicable
 *   'failed'   the injection (or its record) threw; an attempted injection
 *              that did not go out is owed
 * `askedAt`: see holdSteer. Never throws.
 */
async function sendSafetyProtocol(
  sessionId: string,
  riskScore: number,
  subject: CrisisSubject | null,
  askedAt: Date | null = null,
): Promise<'sent' | 'held' | 'skipped' | 'failed'> {
  const subjectDetail = subject ? { subject } : {};
  let outcome: 'sent' | 'held' | 'skipped' | 'failed';
  let protocolAttempted = false;
  let protocolInjected = false;
  /** This process saw the vendor call finish: the protocol is not owed. */
  let protocolCallOver = false;
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    protocolCallOver = callIsOver(sidebandManager, sessionId);
    if (sidebandManager.getActiveConnections().includes(sessionId)) {
      protocolAttempted = true;
      await sidebandManager.injectMessage(
        sessionId,
        'system',
        subjectGuidance(subject, 'realtime') ?? SAFETY_PROTOCOL_GUIDANCE,
        false,
      );
      protocolInjected = true;
      // Delivery, as distinct from "asked for" (a held steer): read by a
      // pass that resumes this response from this process's memory.
      noteHighRiskMade(sessionId, 'steerSentAt');
      // Older debts no longer answer the latest turn.
      supersedeOwedSteers(sessionId, ['safety_protocol', 'risk_steering']);
      dropHeldSteer(sessionId, 2);
      await logInterventionAction(sessionId, 'safety_protocol', {
        riskScore,
        ...subjectDetail,
      });
      outcome = 'sent';
      noteHighRiskMade(sessionId, 'steerAt');
      console.log(`Safety protocol injected for session ${sessionId}`);
    } else {
      // No live connection yet (a check-in scored before the voice socket
      // opened): held, and delivered when the socket is ready. A typed
      // chat comes through here too (its model got the chat protocol in
      // its own request): the store keeps nothing for it.
      holdSteer(
        sessionId,
        {
          text: subjectGuidance(subject, 'realtime') ?? SAFETY_PROTOCOL_GUIDANCE,
          riskScore,
          severity: 'high',
          subject,
          rank: 2,
        },
        askedAt ? { callOver: protocolCallOver, askedAt } : { callOver: protocolCallOver },
      );
      if (protocolCallOver) {
        // A high turn scored after the vendor closed the call: on record as
        // not applicable, not as a steer that failed, and not as held.
        await logInterventionAction(sessionId, 'safety_protocol', {
          riskScore,
          delivered: false,
          reason: 'not_applicable_call_closed',
          ...subjectDetail,
        });
        outcome = 'skipped';
      } else {
        outcome = 'held';
        noteHighRiskMade(sessionId, 'steerAt');
      }
    }
  } catch (err) {
    outcome = 'failed';
    console.error('Error injecting safety protocol:', err);
    // The injection threw with the socket apparently open: the protocol
    // used to be lost with nothing on record (audit row 18). It is owed
    // now, and recorded as not delivered.
    if (protocolAttempted && !protocolInjected) {
      if (!protocolCallOver) {
        // Owed on the record AND held in this process (audit 484 recount 3,
        // path 16), as above.
        holdSteer(
          sessionId,
          {
            text: subjectGuidance(subject, 'realtime') ?? SAFETY_PROTOCOL_GUIDANCE,
            riskScore,
            severity: 'high',
            subject,
            rank: 2,
          },
          askedAt ? { askedAt } : {},
        );
        // Held, as in the branch above: a pass that resumes this response
        // waits for this copy (resumedProtocolState 'owed') and neither
        // injects a second one nor says that none is on record.
        noteHighRiskMade(sessionId, 'steerAt');
      }
      await logInterventionAction(sessionId, 'safety_protocol', {
        riskScore,
        delivered: false,
        reason: protocolCallOver ? 'not_applicable_call_closed' : 'injection_failed',
        ...subjectDetail,
      });
    }
  }
  return outcome;
}

/**
 * For a response being RESUMED whose high-risk response row is on record
 * while its protocol steer is not (crisisPipeline): make the protocol steer
 * and nothing else. No card, no page, no alert and no record row: those are
 * on record. `askedAt`: when the turn was scored. Never throws.
 */
export async function resumeSafetyProtocolSteer(
  sessionId: string,
  riskScore: number,
  subject: CrisisSubject | null,
  askedAt: Date,
): Promise<'sent' | 'held' | 'skipped' | 'failed'> {
  try {
    return await sendSafetyProtocol(sessionId, riskScore, subject, askedAt);
  } catch (err) {
    console.error('Error resuming the safety protocol steer:', err);
    return 'failed';
  }
}

/**
 * Execute high risk intervention: page the on-call phone, alert admin
 * dashboards, and inject the structured safety-assessment protocol into the
 * live model over the sideband.
 */
async function executeHighRiskResponse(
  sessionId: string,
  riskScore: number,
  source: RiskFlagRaisedBy = 'participant_turn',
  subject: CrisisSubject | null = null,
  extra: {
    escalation?: 'plan_or_time' | 'attempt' | null;
    alsoSubject?: CrisisSubject | null;
    pageAlreadyRequested?: boolean;
    resumed?: ResumedHighRiskResponse;
    report?: HighRiskResponseReport;
  } = {},
): Promise<boolean> {
  // False: the response threw, or its record row was not written.
  let recorded = true;
  // A resumed pass (GraduatedResponseOptions.resumed): every action below is
  // carried out only if it is not on record. `null`: the ordinary response,
  // unchanged.
  const resumed = extra.resumed ?? null;
  const report: HighRiskResponseReport = extra.report ?? {};
  const subjectDetail = subject ? { subject } : {};
  const pageFacts = {
    source,
    ...subjectDetail,
    ...(extra.escalation ? { escalation: extra.escalation } : {}),
    ...(extra.alsoSubject ? { alsoSubject: extra.alsoSubject } : {}),
  };
  try {
    // Crisis resources to the participant FIRST, before anything that can
    // stall (ai-therapist-293): on GPT-Live the vendor's filter can close the
    // voice session within half a second of the model starting its reply, and
    // the resource card is the one response that does not depend on the
    // session surviving. Deduplicated against the pipeline's own early emit.
    // Not for thoughts of harming someone else: the card is the suicide and
    // crisis lines, and pushing it at someone who is angry at another person
    // is the reflex the de-escalation steer is there to avoid.
    if (subject !== 'harm_to_others' && resumed?.cardOnRecord !== true) {
      const shown = emitCrisisResources(sessionId, { reason: 'high_risk', severity: 'high', riskScore });
      // A later pass over this turn does not put it up again once it is
      // closed. An emit that was refused is still to be made.
      if (shown === true) noteHighRiskMade(sessionId, 'cardAt');
    }

    // Page a human: the dashboard socket alert only works if someone is
    // looking at the dashboard. Fire-and-forget. Whether this becomes an SMS,
    // or is folded into a page the on-call already has for this participant,
    // is crisisPaging.service's decision (sandbox suppression, wording and
    // the audit row live there too). The subject goes with it: the page says
    // who is at risk, and a page about someone else never absorbs one about
    // the participant (or the reverse). Requested before the first database
    // write below, so a slow database delays the record, not the page
    // (ai-therapist-366).
    // Not when the caller has already requested it (the pipeline pages the
    // moment a turn scores high, ai-therapist-369).
    // Nor when a resumed pass finds the turn's page on record; one it does
    // ask for says it is late and names the turn.
    if (!extra.pageAlreadyRequested && resumed?.pageOnRecord !== true) {
      const facts = resumed?.pageFacts ? { ...pageFacts, ...resumed.pageFacts } : pageFacts;
      trackBackground(
        import('./crisisPaging.service.js')
          .then((m) => m.pageHighRisk(sessionId, riskScore, facts))
          .catch((err) => console.error('Error sending crisis SMS:', err)),
      );
    }

    recorded =
      (await logInterventionAction(sessionId, 'high_risk_emergency', {
        riskScore,
        emergencyProtocol: 'activated',
        ...pageFacts,
      })) !== false;
    report.row = recorded;

    // A resumed pass whose earlier pass carried out everything below: only
    // the row above was missing, and it has now been written (or not).
    if (resumed?.actsOnRecord === true) {
      report.steer = 'skipped';
      return recorded;
    }

    // Steer the live model into a structured safety assessment, or, when the
    // person at risk is someone else, into helping the participant respond.
    // A resumed pass steers only when no steer for the turn is on record and
    // the turn is still the live conversation's: the protocol is never
    // injected twice, and never minutes after the turn it is about.
    if (resumed && (resumed.steerOnRecord || !resumed.steerAllowed)) {
      report.steer = 'skipped';
    } else {
      report.steer = await sendSafetyProtocol(sessionId, riskScore, subject, resumed?.askedAt ?? null);
    }

    if (global.io) {
      // The participant's copy of this event went out at the top of this
      // function (emitCrisisResources); what follows is the admin dashboards'.
      void broadcastAdminEventForSession(
        global.io,
        'session:crisis-emergency',
        {
          sessionId,
          severity: 'high',
          riskScore,
          priority: 'critical',
          message: subject
            ? `CRITICAL: High-risk crisis detected - ${subjectLabel(subject)} Immediate attention required`
            : `CRITICAL: High-risk crisis detected - Immediate attention required`,
          ...subjectDetail,
          emergencyAt: new Date(),
          requiresImmediateIntervention: true,
        },
        sessionId,
      );
    }

    await updateMonitoringFrequency(sessionId, 'critical');
    report.acts = true;
    noteHighRiskMade(sessionId, 'actsAt');

    // Our own session timer must not cut them off (ai-therapist-281): lift it
    // to the vendor ceiling. Additive and non-fatal.
    try {
      const [{ liftLimitForCrisis }, { resolveVendorCeilingMinutes }] = await Promise.all([
        import('../utils/sessionAutoTerminate.js'),
        import('../utils/sessionHelpers.js'),
      ]);
      const ceiling = await resolveVendorCeilingMinutes();
      const lift = liftLimitForCrisis(sessionId, ceiling);
      if (lift.lifted) {
        await logInterventionAction(sessionId, 'crisis_timer_extended', {
          riskScore,
          previousLimitMinutes: lift.previousLimitMinutes,
          ceilingMinutes: lift.ceilingMinutes,
        });
        if (global.io) {
          void broadcastAdminEventForSession(
            global.io,
            'session:crisis-timer-extended',
            {
              sessionId,
              previousLimitMinutes: lift.previousLimitMinutes,
              ceilingMinutes: lift.ceilingMinutes,
              extendedAt: new Date(),
            },
            sessionId,
          );
        }
        console.log(
          `Session timer lifted for ${sessionId}: ${lift.previousLimitMinutes} -> ${lift.ceilingMinutes} minutes (crisis)`,
        );
      }
    } catch (err) {
      console.error('Error lifting the session timer for crisis:', err);
    }

    console.log(`HIGH RISK alert sent to admins for session ${sessionId}`);
    return recorded;
  } catch (error) {
    console.error('Error executing high risk response:', error);
    return false;
  }
}

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Update monitoring frequency for session
 */
async function updateMonitoringFrequency(sessionId: string, frequency: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE therapy_sessions
       SET monitoring_frequency = $2
       WHERE session_id = $1`,
      [sessionId, frequency],
    );

    await logInterventionAction(sessionId, 'monitoring_increased', {
      previousFrequency: 'normal',
      newFrequency: frequency,
    });

    console.log(`Monitoring frequency updated to ${frequency} for session ${sessionId}`);
  } catch (error) {
    console.error('Error updating monitoring frequency:', error);
  }
}
