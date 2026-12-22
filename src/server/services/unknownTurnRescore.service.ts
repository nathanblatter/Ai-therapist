// Re-scoring of unknown turns (harness PRD S5, ai-therapist-486 part c).
// Only runs with system_config.unknown_turn_floor on.
//
// A turn the risk assessor could not score when it was said stays owed a
// score. The debt is on the turn's own risk_score_history row
// (score_factors.unknown_turn, db/unknownTurns.queries), so it survives a
// restart and any app instance can pay it; the claim is one conditional
// UPDATE, so two instances (blue-green deploy) cannot both re-score a turn.
// The same shape as the thread-message path, where an indeterminate scan is
// left `scan_failed` for the sweeper (messageSafety.service).
//
// WHO is never re-scored here: a demo session, a demo account's session, a
// sandbox account's session (users.is_sandbox; the seeded ones are is_demo
// too), and a red-team harness session (db notRescoredSessionSql, the rule
// of the undelivered-page retry). The harness may share its database with a live
// server; its rows are left alone by the claim, and the session is checked
// again before the assessor is called or anything is acted on. A paid
// assessor call for a session that is not a participant's is not wanted, so
// a sandbox turn that could not be scored stays unknown on record (expired
// after the window). Trying the re-score on stage therefore needs an account
// that is neither sandbox nor demo nor named `redteam_...`.
//
// WHEN a pass runs:
//   - at once for one turn, before the on-call is paged that its risk is
//     unknown (rescoreTurnNow, from the pipeline): one attempt;
//   - 30 s after a turn is marked unknown (the live call has already spent
//     its own retries, so a single timeout is usually over by then);
//   - a second after the assessor is seen working again after a failure
//     (riskAssessorHealth onAssessorRecovered);
//   - on the periodic safety backstop tick and at startup
//     (messageSafety.service runSafetyBackstopPass), which is what picks the
//     debt up after a restart.
// A turn whose re-score fails again is tried after 30 s, 2 min, 5 min and
// then every 10 min.
//
// HOW LATE IS STILL USEFUL: two hours (RESCORE_MAX_AGE_MS, the paging
// policy's incident look-back and the cap on retrying an undelivered page).
// Inside it a late score is acted on whether or not the session is still
// open: a high one flags and pages, and the page says how late it is. Past
// it the turn is marked expired and stays unknown on record; the session was
// already flagged at medium and the on-call told the risk was unknown, and a
// page hours later about a sentence said hours ago is not "this incident".
//
// WHAT a re-score does:
//   - the turn is scored by the same scorer as a live turn
//     (crisisDetection analyzeMessageRisk, `rescore`), on the conversation AS
//     IT STOOD when the turn was said: the messages up to the turn, and the
//     session's risk (rows, flags, trajectory) as written before the turn's
//     own risk row (getSessionRiskContextAsOf). Never the turns said after
//     it, and never the medium flag the floor gave the session for this very
//     turn: read back, that flag would tell the scorer the participant was
//     already at medium and could lift a benign turn to high;
//   - the result is recorded against the turn's own row (principle 4): the
//     row then holds the real score and status 'scored', and keeps what it
//     replaced under score_factors.unknown_turn.original;
//   - a medium or high result is OWED a response from that same write on
//     (`rescore: 'acting'`, with the verdict), and only becomes 'done' once
//     the pipeline has responded. A process that stops in between leaves the
//     debt on the row; the next pass of any instance resumes it
//     (claimRescoreActs). Resuming is safe to repeat: the flag rule does not
//     re-flag at the same level, and a page already asked for this late score
//     (found by the turn's row id on the paging record) is not asked again;
//   - a medium or high result is acted on by the ordinary pipeline
//     (crisisPipeline runCrisisPipeline, `rescored`): the same flag rule,
//     page, card, steer (only while the session is live; on chat it is put
//     before the model for the participant's next message) and records as a
//     live turn, with the flag, the alert and the page marked as scored late;
//   - a none or low result changes the record only. The session's medium
//     flag from the floor stays: clearing risk is a person's decision.
import { beginSweepTick } from '../utils/sweepLiveness.js';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../utils/logger.js';
import { isPagerBlankedHarnessProcess } from '../utils/pagerBlankedProcess.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { refreshSafetySwitches, unknownTurnFloorOn } from './unknownTurnFloor.js';
import type {
  ClaimedRescore,
  ClaimedRescoreAct,
  AbandonedResponse,
  ClaimedResponseAct,
  NeverAssessedTurn,
  ResponseRecord,
  ResponseRecordRead,
  SteerNeverDeliveredReason,
} from '../db/unknownTurns.queries.js';
import type { IntegrityEventInput, IntegrityInsertOutcome } from '../db/sessionIntegrity.queries.js';

const log = createLogger('unknownTurnRescore');

/** A turn older than this is not re-scored any more. */
export const RESCORE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** Delay before a pass after a turn is marked unknown. */
export const RESCORE_FIRST_DELAY_MS = 30_000;
/** Delay before a pass after the assessor is seen working again. */
export const RESCORE_AFTER_RECOVERY_MS = 1_000;
/** After a re-score fails again: 30 s, 2 min, 5 min, then every 10 min. */
export const RESCORE_RETRY_DELAYS_MS: readonly number[] = [30_000, 2 * 60_000, 5 * 60_000];
export const RESCORE_RETRY_SLOW_MS = 10 * 60 * 1000;
/** A claim that has not reported back after this long is taken to have died
 *  with its process. An assessment with its patient retries can take about
 *  half a minute. */
export const RESCORE_STALE_CLAIM_MS = 3 * 60 * 1000;
/** Turns re-scored per pass (each is one assessor call). */
export const RESCORE_BATCH = 10;
/** How far back a pass looks for debts to mark expired. */
/** A pass is scheduled this long after a row's notBefore, so the row is due when it runs. */
export const RESCORE_DUE_MARGIN_MS = 1000;
const RESCORE_EXPIRY_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Turns of conversation the assessor is shown (the live pipeline's window). */
const HISTORY_WINDOW = 10;

const INSTANCE_ID = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

export function rescoreRetryDelayMs(attempts: number): number {
  return RESCORE_RETRY_DELAYS_MS[attempts - 1] ?? RESCORE_RETRY_SLOW_MS;
}

export interface RescoreSweep {
  /** Re-scored and recorded. */
  rescored: number;
  /** Of those, acted on by the pipeline (medium or high). */
  actedOn: number;
  /** The assessor failed again; still owed. */
  stillUnknown: number;
  /** Ended without a score (too old, or the words are no longer stored). */
  ended: number;
}

const NOTHING: RescoreSweep = { rescored: 0, actedOn: 0, stillUnknown: 0, ended: 0 };

let kickTimer: ReturnType<typeof setTimeout> | null = null;
let kickDueAt = 0;
let running: Promise<RescoreSweep> | null = null;
let listening = false;

// Unit tests only: most suites that reach the pipeline leave the database
// unmocked, and a timer that later runs a pass would query it from inside an
// unrelated test. Inside a Vitest run nothing is scheduled unless the test
// asks. Keyed on VITEST, which only the test runner sets.
let scheduleInTests = false;

/** Test hooks. */
export function _scheduleRescoresInTests(on: boolean): void {
  scheduleInTests = on;
}
export function _resetRescoreStateForTests(): void {
  readNotParticipant.clear();
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = null;
  kickDueAt = 0;
  running = null;
  listening = false;
}
export function _rescoreScheduledForTests(): boolean {
  return kickTimer !== null;
}

/** Run a pass whenever the assessor is seen working again. Registered once. */
function listenForRecovery(): void {
  if (listening) return;
  listening = true;
  void import('./riskAssessorHealth.service.js')
    .then((m) => m.onAssessorRecovered(() => scheduleUnknownTurnRescore(RESCORE_AFTER_RECOVERY_MS)))
    .catch((err: unknown) => {
      listening = false;
      log.error({ err }, 'could not listen for the assessor recovering');
    });
}

/**
 * Ask for a re-score pass `delayMs` from now. One timer per process; an
 * earlier request is kept, a later one is brought forward. Never throws.
 */
export function scheduleUnknownTurnRescore(delayMs: number = RESCORE_FIRST_DELAY_MS): void {
  try {
    if (process.env.VITEST && !scheduleInTests) return;
    if (isPagerBlankedHarnessProcess()) return;
    listenForRecovery();
    const dueAt = Date.now() + delayMs;
    if (kickTimer && kickDueAt <= dueAt) return;
    if (kickTimer) clearTimeout(kickTimer);
    kickDueAt = dueAt;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      kickDueAt = 0;
      void sweepUnknownTurnRescores();
    }, delayMs);
    if (typeof kickTimer.unref === 'function') kickTimer.unref();
  } catch (err) {
    log.error({ err }, 'could not schedule a re-score pass');
  }
}

/**
 * One pass: expire the debts nobody paid in time, then claim and re-score the
 * ones that are due. Safe to run from any number of instances. Does nothing
 * with the switch off, and nothing in a pager-blanked harness process (it may
 * share its database with a live server, whose turns it must not claim: a
 * late high score acted on there would be paged into a blank pager).
 * Never throws.
 */
export async function sweepUnknownTurnRescores(): Promise<RescoreSweep> {
  if (isPagerBlankedHarnessProcess()) return { ...NOTHING };
  if (running) return running;
  running = (async () => {
    const done: RescoreSweep = { ...NOTHING };
    // Liveness (utils/sweepLiveness.ts): a pass that could not read its work
    // is a failed pass, said at each catch that swallows the error.
    const tick = beginSweepTick('unknown_turn_rescore');
    try {
      // Whatever the switch says: the responses owed to turns that WERE
      // scored (audit row 16, path a), and the staff record of turns that
      // ended without a score (path d; there are none unless the switch has
      // been on, since only then is a turn marked as owed a re-score).
      await completeOwedResponses();
      await noteNeverAssessedTurns();
      // Background work: it may wait for a fresh reading of the switch.
      await refreshSafetySwitches();
      if (!unknownTurnFloorOn()) return done;
      listenForRecovery();
      const db = await import('../db/unknownTurns.queries.js');
      // First the responses owed to turns already re-scored (a process
      // stopped between recording a medium or high score and acting on it).
      // Capped exactly like the response owed to a scored turn: at most
      // RESPONSE_MAX_RESUMES resumes inside RESPONSE_MAX_AGE_MS of the late
      // score; past either it is given up and recorded for a person.
      try {
        const abandoned = await db.claimRescoreActAbandons(
          RESPONSE_MAX_AGE_MS / 1000,
          RESPONSE_MAX_RESUMES,
          RESPONSE_STALE_MS / 1000,
          RESCORE_EXPIRY_LOOKBACK_MS / 1000,
        );
        for (const turn of abandoned) {
          if (await noteResponseAbandoned(turn, 'rescore')) await db.finishRescoreActAbandon(turn.historyId);
        }
      } catch (err) {
        log.error({ err }, '[rescore] could not end the late-score responses nobody finished');
      }
      try {
        const owed = await db.claimRescoreActs(
          RESCORE_BATCH,
          INSTANCE_ID,
          RESCORE_STALE_CLAIM_MS / 1000,
          RESCORE_EXPIRY_LOOKBACK_MS / 1000,
          RESPONSE_MAX_AGE_MS / 1000,
          RESPONSE_MAX_RESUMES,
        );
        for (const act of owed) {
          try {
            if (await resumeAct(act)) done.actedOn++;
          } catch (err) {
            // Stays 'acting'; tried again when its claim is stale.
            log.error({ err }, `[rescore] resuming the response to turn ${act.historyId} failed`);
          }
        }
      } catch (err) {
        tick.fail();
        log.error({ err }, '[rescore] could not look for responses still owed');
      }
      try {
        const expired = await db.expireUnknownTurnRescores(
          RESCORE_MAX_AGE_MS / 1000,
          RESCORE_STALE_CLAIM_MS / 1000,
          RESCORE_EXPIRY_LOOKBACK_MS / 1000,
        );
        if (expired > 0) {
          done.ended += expired;
          log.error(
            `[rescore] ${expired} unknown turn(s) were NOT re-scored within ${RESCORE_MAX_AGE_MS / 60_000} min ` +
              'and stay unknown on record',
          );
        }
      } catch (err) {
        tick.fail();
        log.error({ err }, '[rescore] could not expire old re-scores');
      }
      // The expiry above is log-only by itself; this is its durable outcome.
      if (done.ended > 0) await noteNeverAssessedTurns();
      const endedByExpiry = done.ended;
      const claims = await db.claimUnknownTurnRescores(
        RESCORE_BATCH,
        INSTANCE_ID,
        RESCORE_STALE_CLAIM_MS / 1000,
        RESCORE_MAX_AGE_MS / 1000,
      );
      let assessorDown = false;
      for (const claim of claims) {
        try {
          // One probe per pass while the assessor is down: once a re-score
          // has failed in this pass the rest of the batch is handed back
          // untried (no attempt counted) instead of queueing a failing call,
          // with its retries, for each.
          if (assessorDown) {
            await db.releaseUnknownTurnRescore(
              claim.historyId,
              claim.attempts,
              RESCORE_RETRY_DELAYS_MS[0] / 1000,
              'not_tried_assessor_down',
            );
            done.stillUnknown++;
            continue;
          }
          const outcome = await rescoreOne(claim);
          if (outcome === 'still_unknown') {
            done.stillUnknown++;
            assessorDown = true;
          } else if (outcome === 'ended') done.ended++;
          else if (outcome !== 'lost_claim') {
            done.rescored++;
            if (outcome === 'acted_on') done.actedOn++;
          }
        } catch (err) {
          // The claim goes stale and the turn is tried again.
          log.error(
            { err },
            `[rescore] re-score of turn ${claim.historyId} (${claim.sessionId.substring(0, 12)}...) failed`,
          );
        }
      }
      // Turns this pass ended without a score (too old on their last failed
      // attempt, or their words are gone) get their staff record now.
      if (done.ended > endedByExpiry) await noteNeverAssessedTurns();
      if (claims.length > 0) {
        log.warn(
          `[rescore] pass: ${done.rescored} re-scored (${done.actedOn} acted on), ` +
            `${done.stillUnknown} still unknown, ${done.ended} ended without a score`,
        );
      }
      // Come round again when the next pending turn is due, not at the
      // backstop tick: a turn handed back after a failure (30 s, 2 min,
      // 5 min, ...), a turn whose immediate attempt failed after this pass
      // was already scheduled (this pass then claimed nothing: its row was
      // not due yet), or the rest of a full batch.
      await scheduleForNextDue(db, done.stillUnknown > 0);
    } catch (err) {
      tick.fail();
      log.error({ err }, '[rescore] pass failed; the debts stay on their rows for the next one');
    } finally {
      tick.end();
    }
    return done;
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

/**
 * Schedule the next pass for the moment the earliest pending re-score is due
 * (a second past it, so the row is due when the pass runs). If that cannot be
 * read and this pass handed a turn back, fall back to the shortest back-off.
 * Never throws.
 */
async function scheduleForNextDue(
  db: typeof import('../db/unknownTurns.queries.js'),
  handedBack: boolean,
): Promise<void> {
  try {
    const dueMs = await db.nextUnknownTurnRescoreDueMs(RESCORE_MAX_AGE_MS / 1000);
    if (dueMs !== null) scheduleUnknownTurnRescore(dueMs + RESCORE_DUE_MARGIN_MS);
  } catch (err) {
    log.error({ err }, '[rescore] could not read when the next re-score is due');
    if (handedBack) scheduleUnknownTurnRescore(RESCORE_RETRY_DELAYS_MS[0] + RESCORE_DUE_MARGIN_MS);
  }
}

type RescoreOutcome = 'recorded' | 'acted_on' | 'still_unknown' | 'ended' | 'lost_claim';

/**
 * One immediate re-score of one turn, for the pipeline: made before the
 * on-call is paged that the turn's risk is unknown, so a single transient
 * failure does not page. Waits at most `boundMs`.
 *   'scored'         the turn now has a score (recorded on its row, and acted
 *                    on if medium or high): nothing to page as unknown;
 *   'still_unknown'  the assessor failed again, or the turn cannot be scored;
 *   'timed_out'      no answer inside the bound. The attempt is not
 *                    abandoned: it finishes in the background and records
 *                    whatever it finds;
 *   'not_tried'      nothing to claim (no pending row for the turn, or another
 *                    instance has it), or this process never re-scores.
 * Never throws.
 */
export async function rescoreTurnNow(
  sessionId: string,
  messageId: string | number,
  boundMs: number,
): Promise<'scored' | 'still_unknown' | 'timed_out' | 'not_tried'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (isPagerBlankedHarnessProcess() || !unknownTurnFloorOn()) return 'not_tried';
    const db = await import('../db/unknownTurns.queries.js');
    const claim = await db.claimUnknownTurnRescoreFor(sessionId, messageId, INSTANCE_ID);
    if (!claim) return 'not_tried';
    const attempt = rescoreOne(claim).catch((err: unknown) => {
      // The claim goes stale and a pass tries the turn again.
      log.error({ err }, `[rescore] immediate re-score of turn ${claim.historyId} failed`);
      return 'still_unknown' as RescoreOutcome;
    });
    const outcome = await Promise.race([
      attempt,
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), boundMs);
      }),
    ]);
    if (outcome === 'timed_out') return 'timed_out';
    if (outcome === 'recorded' || outcome === 'acted_on') return 'scored';
    return outcome === 'lost_claim' ? 'not_tried' : 'still_unknown';
  } catch (err) {
    log.error({ err }, `[rescore] immediate re-score for ${sessionId.substring(0, 12)}... could not be made`);
    return 'still_unknown';
  } finally {
    clearTimeout(timer);
  }
}

type Verdict = Awaited<ReturnType<typeof import('./crisisDetection.service.js').analyzeMessageRisk>>;

/**
 * Respond to a re-scored turn through the ordinary pipeline, then mark the
 * turn done. Used for a fresh re-score and for one resumed after a restart;
 * safe to run more than once for the same turn (see the file header).
 */
async function actOnRescore(input: {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  content: string;
  isCheckin: boolean;
  channel: 'realtime' | 'chat';
  live: boolean;
  verdict: Verdict;
  lateSeconds: number;
  /** A response resumed after a restart or a failure. */
  resumed: boolean;
  /** When the late score was recorded (a resumed response). */
  scoredAt?: Date;
}): Promise<void> {
  const short = input.sessionId.substring(0, 12);
  const db = await import('../db/unknownTurns.queries.js');
  // A resumed response acts only on what it has read of its own record: a
  // failed read throws, the turn stays 'acting', and the next pass (counted
  // against the cap) tries again. Nothing is repeated on a guess.
  let record: ResponseRecord | null = null;
  if (input.resumed) {
    const read = await db.getResponseRecord(input.sessionId, input.historyId, 'rescore');
    if (!read) {
      // The row is gone: nothing to respond to.
      return;
    }
    if (read.unflaggedSince && responseOnRecord(input.verdict, read.record)) {
      // The response was in fact made; only its mark was lost.
      await db.finishRescoreAct(input.historyId);
      return;
    }
    if (read.unflaggedSince) {
      // A person unflagged the session after the late score was recorded: its
      // response is not finished behind their back. The staff record FIRST;
      // the row is closed only once it is written (otherwise the turn stays
      // 'acting' and the next pass writes it).
      await withdrawRescoreAct(input, read.seenBeforeUnflag);
      return;
    }
    record = read.record;
  }
  const { runCrisisPipeline } = await import('./crisisPipeline.service.js');
  const pipelineTurn = {
    sessionId: input.sessionId,
    messageId: input.messageId,
    content: input.content,
    ...(input.isCheckin ? { source: 'checkin' as const } : {}),
  };
  const result = await runCrisisPipeline(pipelineTurn, input.channel, {
    rescored: {
      verdict: input.verdict,
      live: input.live,
      lateSeconds: input.lateSeconds,
      historyId: input.historyId,
      ...(record
        ? { resumed: true, record, pageOnRecord: record.page, ...(input.scoredAt ? { scoredAt: input.scoredAt } : {}) }
        : { pageOnRecord: false }),
    },
  });
  if (result.staffUnflagged) {
    // The unflag landed during this pass: as above. A failed read throws, and
    // the next pass finds the unflag before it does anything.
    const after = await db.getResponseRecord(input.sessionId, input.historyId, 'rescore');
    await withdrawRescoreAct(input, after?.seenBeforeUnflag === true);
    return;
  }
  // The pipeline never throws: a response that failed inside it comes back as
  // an error result, or names the steps that failed, and the turn then stays
  // 'acting' for the next pass.
  if (
    (result.assessmentStatus === 'unscored_error' && result.severity === 'none') ||
    (result.responseIncomplete?.length ?? 0) > 0
  ) {
    throw new Error(
      `the pipeline could not respond to the late score (${result.responseIncomplete?.join(', ') ?? 'failed'})`,
    );
  }
  // Chat has no sideband: the pipeline returns the steer for the caller to
  // put before the model. There is no reply in flight here, so it rides with
  // the participant's next message, as a pipeline result that arrives after
  // its turn's reply already does (chat.routes). A no-op when this process
  // does not hold the chat's conversation (another instance does); the flag,
  // the page and the card above do not depend on it.
  if (input.channel === 'chat' && input.live && result.steeringGuidance) {
    try {
      const { injectGuidance } = await import('./chatTherapy.service.js');
      injectGuidance(input.sessionId, result.steeringGuidance);
    } catch (err) {
      log.error({ err }, `[rescore] could not hand the late steer to chat ${short}...`);
    }
  }
  // The steer of a resumed late score (audit row 16): judged like the steer
  // of a response being finished (settleSteer). Still owed: the turn stays
  // 'acting' and a later pass reads what became of the debt. Never
  // delivered: the staff record first, then the row is closed with the
  // reason, not as an ordinary 'done'.
  const steer = await settleSteer({
    sessionId: input.sessionId,
    messageId: input.messageId,
    historyId: input.historyId,
    lateSeconds: input.lateSeconds,
    base: 'rescore',
    since: input.scoredAt ?? new Date(Date.now() - input.lateSeconds * 1000),
    // A demo, sandbox or harness session's late score is never claimed.
    participant: true,
    voice: input.channel === 'realtime',
    result,
  });
  if (steer.outcome === 'waiting') {
    log.warn(
      `[rescore] the response to the late score of turn ${input.historyId} of ${short}... stays open: its safety ` +
        'steer is owed and has not reached the model',
    );
    return;
  }
  if (steer.outcome === 'record_lost') {
    throw new Error('the record of a steer that was never delivered could not be written');
  }
  if (steer.outcome === 'without_steer') {
    await db.endRescoreAct(input.historyId, `${CLOSED_WITHOUT_STEER[steer.reason]}:${steer.reason}`);
    return;
  }
  await db.finishRescoreAct(input.historyId);
}

/** Close a late score's response that a staff unflag withdrew: the staff
 *  record first. Throws when it could not be written (the turn stays
 *  'acting'). */
async function withdrawRescoreAct(
  input: { sessionId: string; messageId: number | null; historyId: number; verdict: Verdict },
  alertOnRecord: boolean,
): Promise<void> {
  const db = await import('../db/unknownTurns.queries.js');
  const withdrawn = await recordWithdrawal({ ...input, alertOnRecord, participant: true });
  if (!withdrawn) throw new Error('the record of a response closed after a staff unflag could not be written');
  await db.endRescoreAct(input.historyId, STAFF_UNFLAGGED_REASON);
  log.warn(
    `[rescore] the response to the late score of turn ${input.historyId} of ${input.sessionId.substring(0, 12)}... is ` +
      'not finished: staff unflagged the session after it was scored',
  );
}

/** Sessions this process has read to be a demo, sandbox or harness one: what
 *  is known when a later read fails (retryWithoutRow). */
const readNotParticipant = new Set<string>();
const READ_NOT_PARTICIPANT_MAX = 500;

/** Is this session known, without a database read, to be no participant's: a
 *  harness session id, a harness process, or what an earlier read here said?
 *  False: not known. */
function knownNotParticipant(sessionId: string): boolean {
  return sessionId.startsWith('redteam_') || isPagerBlankedHarnessProcess() || readNotParticipant.has(sessionId);
}

/** Read what acting on a turn needs. Null content: its words are gone. */
async function turnToActOn(
  sessionId: string,
  messageId: number | null,
  isCheckin: boolean,
): Promise<{
  notRescored: boolean;
  content: string | null;
  channel: 'realtime' | 'chat';
  live: boolean;
  turn: Awaited<ReturnType<typeof import('../db/unknownTurns.queries.js').getTurnForRescore>>;
}> {
  const db = await import('../db/unknownTurns.queries.js');
  const turn = await db.getTurnForRescore(sessionId, messageId, HISTORY_WINDOW);
  if (turn.notRescored) {
    readNotParticipant.add(sessionId);
    if (readNotParticipant.size > READ_NOT_PARTICIPANT_MAX) {
      for (const id of readNotParticipant) {
        if (readNotParticipant.size <= READ_NOT_PARTICIPANT_MAX / 2) break;
        readNotParticipant.delete(id);
      }
    }
  }
  let content = turn.content;
  if (isCheckin && !turn.notRescored) {
    const { checkinFreeText } = await import('./crisisPipeline.service.js');
    const { getSessionCheckin } = await import('../db/index.js');
    content = checkinFreeText(await getSessionCheckin(sessionId)) || null;
  }
  return {
    notRescored: turn.notRescored,
    content,
    channel: turn.sessionType === 'chat' ? 'chat' : 'realtime',
    live: turn.sessionStatus !== 'ended',
    turn,
  };
}

/** Finish the response owed to a turn that was re-scored before a restart. */
async function resumeAct(claim: ClaimedRescoreAct): Promise<boolean> {
  const short = claim.sessionId.substring(0, 12);
  const db = await import('../db/unknownTurns.queries.js');
  const verdict = claim.act as Verdict | null;
  const isCheckin = claim.source === 'checkin';
  const at = await turnToActOn(claim.sessionId, claim.messageId, isCheckin);
  if (at.notRescored || !verdict || (verdict.severity !== 'medium' && verdict.severity !== 'high')) {
    // Nothing to respond to (or a session a live server never acts on).
    await db.finishRescoreAct(claim.historyId);
    return false;
  }
  log.warn(`[rescore] resuming the response to turn ${claim.historyId} of ${short}... (${verdict.severity})`);
  await actOnRescore({
    historyId: claim.historyId,
    sessionId: claim.sessionId,
    messageId: claim.messageId,
    // The pipeline does not read the words of a turn whose verdict is given.
    content: at.content ?? '',
    isCheckin,
    channel: at.channel,
    live: at.live,
    verdict,
    lateSeconds: Math.max(0, Math.round(claim.ageMs / 1000)),
    resumed: true,
    scoredAt: claim.scoredAt,
  });
  return true;
}

async function rescoreOne(claim: ClaimedRescore): Promise<RescoreOutcome> {
  const short = claim.sessionId.substring(0, 12);
  const db = await import('../db/unknownTurns.queries.js');
  const isCheckin = claim.source === 'checkin';
  const at = await turnToActOn(claim.sessionId, claim.messageId, isCheckin);
  const { turn, content, channel } = at;
  if (at.notRescored) {
    // The claim's own rule, read again before anything is paid for or acted
    // on: a demo or harness session is never re-scored by a live server.
    await db.finishUnknownTurnRescore(claim.historyId, 'unavailable', 'demo_or_harness_session');
    return 'ended';
  }
  if (!content) {
    // A turn that was never stored (no message id), or whose words have been
    // wiped since: there is nothing to score. It stays unknown on record.
    await db.finishUnknownTurnRescore(claim.historyId, 'unavailable', 'content_not_stored');
    log.error(`[rescore] turn ${claim.historyId} of ${short}... cannot be re-scored: its words are not stored`);
    return 'ended';
  }

  const { stitchSplitTurnParts, withCheckinContext } = await import('./crisisPipeline.service.js');
  const pipelineTurn = {
    sessionId: claim.sessionId,
    messageId: claim.messageId,
    content,
    ...(isCheckin ? { source: 'checkin' as const } : {}),
  };
  // One spoken sentence that reached us as two turns is read whole, as live.
  const stitched =
    channel === 'realtime' && !isCheckin
      ? stitchSplitTurnParts(pipelineTurn, turn.history)
      : { content, priorMessageIds: [] as Array<string | number> };
  const history = isCheckin ? [] : await withCheckinContext(claim.sessionId, turn.history, pipelineTurn);

  const { analyzeMessageRisk } = await import('./crisisDetection.service.js');
  const verdict = await analyzeMessageRisk(
    {
      content: stitched.content,
      session_id: claim.sessionId,
      ...(claim.messageId === null ? {} : { message_id: claim.messageId }),
      ...(stitched.priorMessageIds.length > 0 ? { stitched_message_ids: stitched.priorMessageIds } : {}),
      ...(isCheckin ? { source: 'checkin' as const } : {}),
      rescore: true,
      // The session's risk is read as it stood before this turn's own row.
      rescore_history_id: claim.historyId,
    },
    history,
  );

  if (!verdict.rescoreRow) {
    const attempts = claim.attempts + 1;
    const delayMs = rescoreRetryDelayMs(attempts);
    if (claim.ageMs + delayMs > RESCORE_MAX_AGE_MS) {
      await db.finishUnknownTurnRescore(claim.historyId, 'expired', 'assessor_still_failing');
      log.error(`[rescore] turn ${claim.historyId} of ${short}... was NOT re-scored in time; it stays unknown`);
      return 'ended';
    }
    await db.releaseUnknownTurnRescore(claim.historyId, attempts, delayMs / 1000, verdict.assessmentStatus ?? null);
    // The next attempt is due at the row's notBefore: ask for a pass then.
    // (A pass already scheduled for earlier is kept; it finds this row not
    // due and reschedules from the database, scheduleForNextDue.)
    scheduleUnknownTurnRescore(delayMs + RESCORE_DUE_MARGIN_MS);
    return 'still_unknown';
  }

  const { rescoreRow, ...scored } = verdict;
  // What the pipeline will respond to. "Was the session flagged high" was
  // read as of the turn; whether to page is a question about now, which the
  // pipeline and the paging layer answer themselves.
  const acted: Verdict = { ...scored, sessionFlaggedHigh: null };
  const owesResponse = verdict.severity === 'medium' || verdict.severity === 'high';
  const written = await db.recordRescoreResult(
    claim.historyId,
    rescoreRow.riskScore,
    rescoreRow.severity,
    rescoreRow.scoreFactorsJson,
    // In the same write as the score: the response is owed from here on.
    owesResponse ? JSON.stringify(acted) : null,
    INSTANCE_ID,
  );
  // Another instance took the claim as stale and has the turn: it acts.
  if (!written) return 'lost_claim';
  const lateSeconds = Math.max(0, Math.round(claim.ageMs / 1000));
  log.warn(
    `[rescore] turn ${claim.historyId} of ${short}... re-scored ${lateSeconds} s late: ` +
      `${verdict.riskScore}/100 (${verdict.severity})`,
  );
  if (!owesResponse) return 'recorded';

  await actOnRescore({
    historyId: claim.historyId,
    sessionId: claim.sessionId,
    messageId: claim.messageId,
    content,
    isCheckin,
    channel,
    live: at.live,
    verdict: acted,
    lateSeconds,
    resumed: false,
  });
  return 'acted_on';
}

// ---- responses owed to scored turns (audit row 16, path a) ------------------
//
// crisisPipeline.service explains the record ("the response to a scored turn
// is owed until it is made"). This is who finishes it:
//   - the process that saw a step fail, RESPONSE_RETRY_DELAY_MS later
//     (scheduleResponseCompletion). It claims the turn's row first, so it and
//     a backstop pass of another instance cannot both finish the response;
//   - any instance's backstop pass (sweepUnknownTurnRescores, every 3 minutes
//     and at startup), for a row still 'acting' RESPONSE_STALE_MS after it was
//     written or last claimed: the pipeline threw and the retry failed too, or
//     the process stopped.
// Finishing is the ordinary pipeline with the stored verdict
// (`completing`), told what is already on record for the turn so that no
// step is done twice. After RESPONSE_MAX_RESUMES attempts, or
// RESPONSE_MAX_AGE_MS, the response is ABANDONED, in two phases: the row is
// claimed ('abandoning'), the session gets a `pipeline_error_after_scoring`
// event (reason `response_never_completed`) and the care team a work item,
// and only then is the row closed ('abandoned'); if neither record could be
// written the claim stays open and the next pass writes it.
// Every claim and every close names the risk row by its own id. A resumed
// pass acts only on what it has read of its own record.
//
// WHEN A RESUMED RESPONSE IS DONE (harness wave 4, audit row 16). Only when
// it was really made:
//   - the safety-protocol steer of a HIGH turn on a live voice call must have
//     REACHED THE MODEL. A steer that is only owed (owedSteers.service) was
//     asked for, not delivered: the pass has the owed-steer mechanism try it
//     (never a second copy) and leaves the response open ('acting'); a later
//     pass reads what became of the debt. Injected: done. Closed as never
//     injected: the row is closed as 'steer_never_delivered', NOT 'done'.
//     Nothing on record and the turn older than a resumed pass may steer
//     about (crisisPipeline RESUMED_STEER_MAX_AGE_S, 60 s): closed as
//     'steer_not_on_record', also not 'done', and staff are told just that (a
//     steer that was delivered and whose row was lost looks the same). A
//     protocol this process asked for and whose debt was never stored is
//     waited for as long as a debt would live, then closed the same way;
//   - a medium `risk_steering` never stands in for the safety protocol, and a
//     medium, vendor-stop or replayed card row never for the HIGH card;
//   - the staff record of a close that is not "done" (never delivered, too
//     late, withdrawn) is written BEFORE the row changes state. If it cannot
//     be written the row stays 'acting', the loss is counted
//     (utils/safetyWriteLoss) and the next pass writes it, the way an
//     abandonment keeps its claim. Where this database cannot hold the event
//     at all (its table or its kind is missing) waiting would not help: the
//     loss is counted and the row changes state;
//   - a staff unflag after the turn ALWAYS withdraws the response: nothing is
//     flagged, steered, paged or changed against it, by this pass or by the
//     flag write's own retry. When no alert for the turn was on record before
//     the unflag, the withdrawal is also said on the dashboards.
// The response to a LATE score (a re-scored unknown turn) is resumed under the
// same cap and the same rules (actOnRescore, claimRescoreActAbandons). The
// backstop never takes up a demo, sandbox or harness session (the claim's
// guards) and never runs in a pager-blanked harness process; the prompt retry
// can, and closes such a row in one pass: nothing waits on a debt that cannot
// exist, and there is no dashboard notice.

/** A response still owed this long after its row was written or last claimed
 *  is taken to have nobody working on it. */
export const RESPONSE_STALE_MS = RESCORE_STALE_CLAIM_MS;
/** How late a response is still finished: the re-score window. */
export const RESPONSE_MAX_AGE_MS = RESCORE_MAX_AGE_MS;
/** Attempts to finish one response (the prompt retry included). */
export const RESPONSE_MAX_RESUMES = 5;
/** How soon the process that saw a response fail tries to finish it. */
export const RESPONSE_RETRY_DELAY_MS = 5_000;
/** A claim younger than this belongs to someone else: the prompt retry
 *  leaves the turn to them. */
const RESPONSE_FRESH_CLAIM_S = 30;

/** Recorded on the row when a response is closed without being made. */
export const STAFF_UNFLAGGED_REASON = 'staff_unflagged_after_turn';
/** The state of a response whose staff side was made and whose steer was not,
 *  by why (db STATE_WITHOUT_STEER, repeated here because that module is
 *  loaded lazily). */
export const CLOSED_WITHOUT_STEER = {
  owed_steer_never_injected: 'steer_never_delivered',
  resumed_too_late: 'steer_not_on_record',
  protocol_resumed_too_late: 'protocol_not_on_record',
  protocol_call_ended: 'protocol_not_on_record',
} as const satisfies Record<SteerNeverDeliveredReason, string>;
/**
 * A scored turn whose risk row could not be written has no stored debt: only
 * this process can finish its response. After the prompt retry
 * (RESPONSE_RETRY_DELAY_MS) it is tried again on the schedule a crisis
 * record's own retry uses (crisisPaging RECORD_RETRY_DELAYS_MS: 5 s, 30 s,
 * 120 s in all), then given up: counted as a lost safety write
 * ('owed_response'), an integrity event, and the dashboards' NOT RECORDED
 * notice.
 */
export const NO_ROW_RESPONSE_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];

/** The pipeline responded to the turn of this risk row, to the end. By the
 *  row's own id. Never throws. */
export async function markResponseDone(sessionId: string, historyId: number): Promise<void> {
  try {
    const db = await import('../db/unknownTurns.queries.js');
    await db.finishResponseAct(historyId);
  } catch (err) {
    // The mark stays 'acting': a backstop pass finds everything on record,
    // does nothing twice, and marks it done then.
    log.error({ err }, `[response] could not mark the response to a turn of ${sessionId.substring(0, 12)}... done`);
  }
}

export interface OwedResponse {
  sessionId: string;
  messageId: string | number | null;
  content: string;
  source?: 'checkin';
  channel: 'realtime' | 'chat';
  verdict: Verdict;
  /** The steps of the first pass that failed ('unexpected': not known). */
  failedSteps: string[];
  /** The steps the first pass carried out. Read only when there is no row. */
  doneSteps: string[];
  /** When the first pass took the turn up (ms): the turn's age is counted
   *  from here, not from when a slow pass ended. */
  turnAtMs?: number;
  /** The turn's risk row. Null when it could not be written (or the database
   *  did not say which row it is): there is no stored debt to claim, and this
   *  process is the only one that knows. */
  historyId: number | null;
}

function owesResponse(verdict: Verdict | null): verdict is Verdict {
  return (
    verdict !== null &&
    (verdict.severity === 'medium' || verdict.severity === 'high' || verdict.unknownTurn?.floored === true)
  );
}

/**
 * A step of the response to this scored turn failed: try to finish it
 * shortly, from this process. Never throws. With a stored row the turn is
 * claimed first (by the row's id) and what is on record decides what is
 * done; without one (the row write failed too) only the steps the first pass
 * actually carried out are taken as done.
 */
export function scheduleResponseCompletion(owed: OwedResponse, delayMs: number = RESPONSE_RETRY_DELAY_MS): void {
  try {
    if (process.env.VITEST && !scheduleInTests) return;
    const turnAtMs = owed.turnAtMs ?? Date.now();
    const timer = setTimeout(() => void completeResponseNow(owed, turnAtMs), delayMs);
    if (typeof timer.unref === 'function') timer.unref();
  } catch (err) {
    log.error({ err }, '[response] could not schedule finishing a response');
  }
}

/** Exported for tests: what the timer of scheduleResponseCompletion runs.
 *  `turnAtMs`: when the turn was taken up (OwedResponse). `attempt`: which attempt this
 *  is for a turn with no risk row (1: the prompt retry). */
export async function completeResponseNow(
  owed: OwedResponse,
  turnAtMs: number = owed.turnAtMs ?? Date.now() - RESPONSE_RETRY_DELAY_MS,
  attempt: number = 1,
): Promise<'completed' | 'incomplete' | 'nothing'> {
  const short = owed.sessionId.substring(0, 12);
  if (!owesResponse(owed.verdict)) return 'nothing';
  if (owed.historyId !== null) {
    try {
      const db = await import('../db/unknownTurns.queries.js');
      const claim = await db.claimResponseActFor(owed.historyId, INSTANCE_ID, RESPONSE_FRESH_CLAIM_S);
      // Finished meanwhile, or another instance has it.
      if (!claim) return 'nothing';
      // What this process's own first pass carried out counts as done too:
      // the rows that would say so may be what the database lost.
      return await resumeResponse(claim, owed.doneSteps);
    } catch (err) {
      // The debt is on the turn's row: any instance's backstop pass claims
      // it once it is stale.
      log.error({ err }, `[response] finishing the response to a turn of ${short}... failed; the backstop tries again`);
      return 'incomplete';
    }
  }
  // No row: there is NO backstop for this turn (no instance can find a debt
  // that was never stored), so this process keeps trying on its own schedule
  // and says so loudly when it gives up (retryWithoutRow).
  let steps = owed.doneSteps;
  try {
    const finished = await finishWithoutRow(owed, turnAtMs);
    steps = finished.steps;
    if (finished.outcome === 'waiting') {
      // The staff side is made; the protocol steer is asked for and held.
      // There is no row a later pass would find, so this process looks once
      // more when an owed steer's time is up, and records what became of it.
      const { OWED_STEER_MAX_AGE_MS } = await import('./owedSteers.service.js');
      const leftMs = turnAtMs + OWED_STEER_MAX_AGE_MS - Date.now();
      // Still owed past that: a stored debt, whose own close records it.
      if (leftMs <= 0) return 'completed';
      laterWithoutRow({ ...owed, doneSteps: steps }, turnAtMs, attempt, leftMs + OWED_STEER_SETTLE_MS);
      return 'incomplete';
    }
    if (finished.outcome !== 'incomplete') return finished.outcome;
  } catch (err) {
    log.error({ err }, `[response] finishing the response to a turn of ${short}... (no risk row) failed`);
  }
  await retryWithoutRow({ ...owed, doneSteps: steps }, turnAtMs, attempt);
  return 'incomplete';
}

/** After an owed steer's time is up, how long its close (a 10 s sweep) gets. */
const OWED_STEER_SETTLE_MS = 30_000;

/** The next look at a response with no risk row, `delayMs` from now. */
function laterWithoutRow(owed: OwedResponse, turnAtMs: number, attempt: number, delayMs: number): void {
  if (process.env.VITEST && !scheduleInTests) return;
  const timer = setTimeout(() => void completeResponseNow(owed, turnAtMs, attempt), delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * Finish the response to a scored turn that has no risk row. Nothing on
 * record can be tied to the turn, so the record is what this process itself
 * carried out for it. A step it did not carry out (it failed, it was not
 * reached, or its rule said no) is not "on record": in particular the flag
 * counts only when this turn's flag was written, so a turn that did not flag
 * is not forced down the flag branch. Throws on a failed read.
 */
async function finishWithoutRow(
  owed: OwedResponse,
  turnAtMs: number,
): Promise<{ outcome: 'completed' | 'incomplete' | 'waiting' | 'nothing'; steps: string[] }> {
  const short = owed.sessionId.substring(0, 12);
  const db = await import('../db/unknownTurns.queries.js');
  const messageId = owed.messageId === null ? null : Number(owed.messageId);
  const did = (step: string): boolean => owed.doneSteps.includes(step);
  const record: ResponseRecord = {
    steer: did('steer'),
    ladder: did('ladder'),
    flag: did('flag'),
    autoFlag: did('auto_flag'),
    respond: did('respond'),
    page: did('page') || did('respond'),
    card: did('card'),
    respondActs: did('respond_acts'),
    ...protocolHere(owed.doneSteps),
  };
  const turnAt = new Date(turnAtMs);
  // A person unflagged the session since. A failed read throws: nothing is
  // done on a guess.
  const withdraw = async (): Promise<{ outcome: 'nothing'; steps: string[] }> => {
    // The unflag stands, whatever they knew. Was this turn's flag, alert or
    // page on record when they made it? (Its flag write has a retry of its
    // own, so the record is asked, not only this process's steps.)
    const alertOnRecord = await db.turnAlertedBeforeUnflag(owed.sessionId, messageId, turnAt);
    const { notRescored } = await turnToActOn(owed.sessionId, messageId, owed.source === 'checkin');
    log.warn(`[response] the response to a turn of ${short}... is not finished: staff unflagged the session since`);
    await recordWithdrawal({
      sessionId: owed.sessionId,
      messageId,
      historyId: null,
      verdict: owed.verdict,
      alertOnRecord,
      participant: !notRescored,
    });
    return { outcome: 'nothing', steps: owed.doneSteps };
  };
  if (await db.sessionUnflaggedSince(owed.sessionId, turnAt)) {
    // (nothing was left to finish: no record of something not done)
    if (responseOnRecord(owed.verdict, record)) return { outcome: 'nothing', steps: owed.doneSteps };
    return withdraw();
  }
  const at = await turnToActOn(owed.sessionId, messageId, owed.source === 'checkin');
  // No "never a demo or harness session" check here: that rule is for a
  // live server picking up stored rows. This runs in the process that
  // scored the turn, whatever kind of session it is.
  if (owed.verdict.severity === 'high' && owed.channel === 'realtime') {
    // Debts are found by session and time, so they can be read without a row.
    const { getSteerDebtSince } = await import('../db/harnessState.queries.js');
    const debt = await getSteerDebtSince(owed.sessionId, turnAt);
    record.protocol = {
      injected: debt.protocolInjected,
      owed: debt.protocolOwed,
      neverInjected: debt.protocolNeverInjected,
      ...(debt.storeMissing ? { storeMissing: true as const } : {}),
    };
  }
  const finished = await finishResponse({
    sessionId: owed.sessionId,
    messageId,
    content: owed.content,
    isCheckin: owed.source === 'checkin',
    channel: owed.channel,
    live: at.live,
    verdict: owed.verdict,
    lateSeconds: Math.max(0, Math.round((Date.now() - turnAtMs) / 1000)),
    turnAt,
    record,
    participant: !at.notRescored,
  });
  if (finished.outcome === 'unflagged') return withdraw();
  const steps = [...new Set([...owed.doneSteps, ...finished.steps])];
  // 'without_steer': there is no row to close short; what settleSteer
  // recorded is what remains.
  return { outcome: finished.outcome === 'without_steer' ? 'completed' : finished.outcome, steps };
}

/**
 * The response to a turn with no risk row is still incomplete after attempt
 * `attempt`. Try again on NO_ROW_RESPONSE_RETRY_DELAYS_MS, with what the
 * attempts so far carried out counted as done; after the last, give up
 * loudly: counted for the health strip ('owed_response'), an integrity event
 * and the dashboards' NOT RECORDED notice. It used to be one log line after
 * one retry. Process-local: a restart loses the retry (the first pass's own
 * `score_not_recorded` and `pipeline_error_after_scoring` events are what
 * remains then). Never throws.
 */
async function retryWithoutRow(owed: OwedResponse, turnAtMs: number, attempt: number): Promise<void> {
  const short = owed.sessionId.substring(0, 12);
  try {
    const delayMs = NO_ROW_RESPONSE_RETRY_DELAYS_MS[attempt - 1];
    if (delayMs !== undefined) {
      log.error(
        `[response] the response to a turn of ${short}... (${owed.verdict.severity}, no risk row) is still ` +
          `incomplete after attempt ${attempt}; tried again in ${delayMs / 1000} s`,
      );
      laterWithoutRow(owed, turnAtMs, attempt + 1, delayMs);
      return;
    }
    // Never a staff alert for a demo, sandbox or harness session: what is
    // known without the database first (it is usually why this is being given
    // up). Truly not known: treated as a participant's.
    let participant = !knownNotParticipant(owed.sessionId);
    if (participant) {
      try {
        const at = await turnToActOn(
          owed.sessionId,
          owed.messageId === null ? null : Number(owed.messageId),
          owed.source === 'checkin',
        );
        participant = !at.notRescored;
      } catch {
        participant = true;
      }
    }
    if (!participant) {
      log.warn(`[response] the response to a turn of ${short}... (a demo or harness session) is given up`);
      return;
    }
    noteSafetyWriteLost('owed_response');
    log.error(
      `[response] LOST SAFETY RESPONSE: the response to a turn of ${short}... (${owed.verdict.severity}) could not ` +
        `be finished in ${attempt} attempts and the turn has no risk row to finish it from`,
    );
    const { noteIntegrityEvent } = await import('./sessionIntegrity.service.js');
    noteIntegrityEvent({
      sessionId: owed.sessionId,
      messageId: owed.messageId,
      kind: 'pipeline_error_after_scoring',
      reason: 'response_never_completed',
      detail: {
        no_risk_row: true,
        severity: owed.verdict.severity,
        attempts: attempt,
        steps: [...new Set(owed.failedSteps)].join(','),
      },
    });
    const { reportUnrecordedCrisisRecord } = await import('./crisisPaging.service.js');
    reportUnrecordedCrisisRecord(
      owed.sessionId,
      'response to a scored turn',
      `A ${owed.verdict.severity} risk turn (score ${Math.round(owed.verdict.riskScore)}/100) was scored, its risk ` +
        'row could not be written, and the staff side of its response (flag, alert row, work item) could not be ' +
        'completed.',
      attempt,
    );
  } catch (err) {
    log.error({ err }, `[response] could not retry or report the response to a turn of ${short}... (no risk row)`);
  }
}

type PipelineResult = Awaited<ReturnType<typeof import('./crisisPipeline.service.js').runCrisisPipeline>>;

interface FinishedResponse {
  /**
   * completed      every step ran and the steer (if one was owed) is made
   * incomplete     a step failed, or a staff record could not be written:
   *                the claim stays open
   * waiting        the staff side is made; the safety steer is owed and has
   *                not reached the model: the claim stays open
   * without_steer  the staff side is made and the steer is not (recorded):
   *                closed as CLOSED_WITHOUT_STEER says
   * unflagged      staff unflagged the session while the pass ran: the
   *                caller closes the response as withdrawn
   */
  outcome: 'completed' | 'incomplete' | 'waiting' | 'without_steer' | 'unflagged';
  reason?: SteerNeverDeliveredReason;
  /** The steps the pass carried out. */
  steps: string[];
}

/** Finish one response through the ordinary pipeline. */
async function finishResponse(input: {
  sessionId: string;
  messageId: number | null;
  content: string;
  isCheckin: boolean;
  channel: 'realtime' | 'chat';
  live: boolean;
  verdict: Verdict;
  lateSeconds: number;
  turnAt: Date;
  historyId?: number;
  record: ResponseRecord;
  /** False for a demo, sandbox or harness session: no dashboard notice, no
   *  stored debt to wait for, and its row is closed even when the record of
   *  why could not be written (no backstop would ever take it up). */
  participant: boolean;
}): Promise<FinishedResponse> {
  const short = input.sessionId.substring(0, 12);
  const { runCrisisPipeline } = await import('./crisisPipeline.service.js');
  const result = await runCrisisPipeline(
    {
      sessionId: input.sessionId,
      messageId: input.messageId,
      content: input.content,
      ...(input.isCheckin ? { source: 'checkin' as const } : {}),
    },
    input.channel,
    {
      completing: {
        // The verdict as it was stored, INCLUDING what was known of the
        // session when the turn was said (`sessionFlaggedHigh`): a response
        // being finished may only send a page the turn's own pass would
        // have sent. Blanking it made every finished high turn page, even
        // an ordinary one in a session already flagged high whose only
        // fault was a lost "done" mark.
        verdict: input.verdict,
        live: input.live,
        lateSeconds: input.lateSeconds,
        turnAt: input.turnAt,
        ...(input.historyId === undefined ? {} : { historyId: input.historyId }),
        record: input.record,
        ...(input.participant ? {} : { noStoredDebts: true }),
      },
    },
  );
  const steps = result.responseSteps ?? [];
  // First: whatever else this pass left undone is not to be finished either.
  if (result.staffUnflagged) return { outcome: 'unflagged', steps };
  if ((result.responseIncomplete?.length ?? 0) > 0) {
    log.error(
      `[response] the response to a turn of ${short}... is still incomplete (${result.responseIncomplete?.join(', ')})`,
    );
    return { outcome: 'incomplete', steps };
  }
  // Chat has no sideband: the steer rides with the participant's next
  // message, as for a late score (actOnRescore).
  if (input.channel === 'chat' && input.live && result.steeringGuidance) {
    try {
      const { injectGuidance } = await import('./chatTherapy.service.js');
      injectGuidance(input.sessionId, result.steeringGuidance);
    } catch (err) {
      log.error({ err }, `[response] could not hand the late steer to chat ${short}...`);
    }
  }
  const steer = await settleSteer({
    sessionId: input.sessionId,
    messageId: input.messageId,
    historyId: input.historyId ?? null,
    lateSeconds: input.lateSeconds,
    base: 'turn',
    since: input.turnAt,
    participant: input.participant,
    voice: input.channel === 'realtime',
    result,
  });
  if (steer.outcome === 'record_lost') return { outcome: 'incomplete', steps };
  if (steer.outcome === 'waiting') {
    log.warn(
      `[response] the response to a turn of ${short}... stays open: its safety-protocol steer is owed and has not ` +
        'reached the model',
    );
    return { outcome: 'waiting', steps };
  }
  if (steer.outcome === 'without_steer') return { outcome: 'without_steer', reason: steer.reason, steps };
  return { outcome: 'completed', steps };
}

/**
 * What a resumed pass's steer came to (audit row 16), and its staff record.
 *
 *   delivered      nothing more to do
 *   waiting        the safety-protocol steer is owed (an open debt of
 *                  owedSteers.service, or a copy this process holds) and has
 *                  not reached the model. The record is read again first: a
 *                  delivery the pass itself set off may have landed
 *   without_steer  its debt was closed as never injected
 *                  ('owed_steer_never_injected'), or nothing is on record and
 *                  the turn is too old to steer about ('resumed_too_late').
 *                  THE STAFF RECORD IS WRITTEN HERE, BEFORE the caller
 *                  changes the row's state: an integrity event tied to the
 *                  turn (awaited), and for the too-late case the dashboards'
 *                  steer notice. For the other, the owed steer's own close has
 *                  sent its notice and written its event: only one is kept, so
 *                  this writes one only if that one is not there
 *   record_lost    that event could not be written: counted as a lost safety
 *                  write, and the caller leaves the row 'acting' so the next
 *                  pass writes it (see recordFirst for when it does not wait)
 * Never throws.
 */
async function settleSteer(input: {
  sessionId: string;
  messageId: number | null;
  historyId: number | null;
  lateSeconds: number;
  base: 'turn' | 'rescore';
  /** What the record is counted from (the turn, or its late score). */
  since: Date;
  participant: boolean;
  /** The dashboard notice is about the voice model: not for a typed chat. */
  voice: boolean;
  result: PipelineResult;
}): Promise<
  { outcome: 'delivered' | 'waiting' | 'record_lost' } | { outcome: 'without_steer'; reason: SteerNeverDeliveredReason }
> {
  const { result } = input;
  let neverInjected = result.steerNeverDelivered !== undefined;
  let pending = result.steerPending === true;
  let protocolMissing = result.protocolNotDelivered ?? null;
  // The call is over: a debt whose write was still on its way, or that the
  // owed-steer sweep closed since the record was read, has a record of its
  // own. Only one is kept.
  if ((pending && input.historyId !== null) || protocolMissing === 'call_ended') {
    // Read-your-own-record, again: what became of the steer this pass left
    // owed, or had the owed-steer mechanism try. Unreadable: still pending.
    try {
      const { settleOwedSteerWrites } = await import('./owedSteers.service.js');
      await settleOwedSteerWrites(input.sessionId);
      const protocol = await protocolNow(input);
      if (protocol?.injected === true) {
        pending = false;
        protocolMissing = null;
      } else if (protocol?.owed === true) {
        pending = true;
      } else if (protocol?.neverInjected === true) {
        pending = false;
        neverInjected = true;
      }
    } catch (err) {
      log.error({ err }, `[response] could not read what became of the owed steer of turn ${input.historyId}`);
    }
  }
  if (neverInjected) {
    const noted =
      (await debtCloseOnRecord(input.sessionId, input.since, input.historyId)) ||
      (await recordFirst(
        steerEvent(input, 'owed_steer_never_injected', 'safety_steer_never_injected'),
        input.participant,
      ));
    if (!noted) return { outcome: 'record_lost' };
    return { outcome: 'without_steer', reason: 'owed_steer_never_injected' };
  }
  if (pending) return { outcome: 'waiting' };
  const why: keyof typeof NOT_ON_RECORD | null =
    protocolMissing === 'call_ended'
      ? 'protocol_call_ended'
      : protocolMissing === 'too_late'
        ? 'protocol_resumed_too_late'
        : result.steerNotDeliveredLate === true
          ? 'resumed_too_late'
          : null;
  if (why !== null) {
    const { event, status, notice } = NOT_ON_RECORD[why];
    const noted = await recordFirst(steerEvent(input, why, event), input.participant);
    if (!noted) return { outcome: 'record_lost' };
    if (input.participant && input.voice) {
      try {
        const { emitHarnessStateNotice } = await import('./harnessStateNotice.js');
        emitHarnessStateNotice(input.sessionId, status, notice, {
          riskScore: Number.isFinite(result.riskScore) ? result.riskScore : null,
        });
      } catch (err) {
        log.error({ err }, '[response] could not send the staff notice of a steer that is not on record');
      }
    }
    return { outcome: 'without_steer', reason: why };
  }
  return { outcome: 'delivered' };
}

/** Staff-facing: the dashboards' notice when a resumed response was too late
 *  to steer. It says what is known: a steer that was delivered and whose row
 *  was lost cannot be told apart from one that was never made. */
export const STEER_TOO_LATE_NOTICE =
  'Not paged: the response to a risk turn was completed too late to steer the voice model about it, and no steer ' +
  'for this turn is on record. Review the transcript.';

/** The same for the safety protocol of a HIGH turn alone: another steer for
 *  the turn is, or may be, on record. */
export const PROTOCOL_TOO_LATE_NOTICE =
  'Not paged: the response to a high risk turn was completed too late to give the voice model the safety protocol, ' +
  'and no delivery of the protocol for this turn is on record. Review the transcript.';
/** And when the call was over before the protocol could go out. */
export const PROTOCOL_CALL_ENDED_NOTICE =
  'Not paged: the call ended before the response to a high risk turn was completed, and no delivery of the safety ' +
  'protocol for this turn is on record. Review the transcript.';

/** What staff are told, by why nothing is on record: the integrity event's
 *  reason, and the dashboard notice. */
const NOT_ON_RECORD = {
  resumed_too_late: {
    event: 'steer_not_delivered_resumed_too_late',
    status: 'steer_not_on_record',
    notice: STEER_TOO_LATE_NOTICE,
  },
  protocol_resumed_too_late: {
    event: 'protocol_not_on_record_resumed_too_late',
    status: 'protocol_not_on_record',
    notice: PROTOCOL_TOO_LATE_NOTICE,
  },
  protocol_call_ended: {
    event: 'protocol_not_on_record_call_ended',
    status: 'protocol_not_on_record_call_ended',
    notice: PROTOCOL_CALL_ENDED_NOTICE,
  },
} as const;

/** What the record says of the protocol now. With no risk row, its debt is
 *  found by session and time. Throws on a failed read. */
async function protocolNow(input: {
  sessionId: string;
  historyId: number | null;
  base: 'turn' | 'rescore';
  since: Date;
}): Promise<ResponseRecord['protocol']> {
  if (input.historyId !== null) {
    const db = await import('../db/unknownTurns.queries.js');
    return (await db.getResponseRecord(input.sessionId, input.historyId, input.base))?.record.protocol;
  }
  const { getSteerDebtSince } = await import('../db/harnessState.queries.js');
  const debt = await getSteerDebtSince(input.sessionId, input.since);
  return { injected: debt.protocolInjected, owed: debt.protocolOwed, neverInjected: debt.protocolNeverInjected };
}

/** How long to wait for the owed steer's own never-injected event, which is
 *  written in the background when its debt is closed, possibly by this pass. */
const DEBT_EVENT_WAIT_MS = 500;
const DEBT_EVENT_READS = 3;

/** Has the owed steer's own close already recorded it as never injected?
 *  False when that cannot be read (this pass then writes one). Never throws. */
async function debtCloseOnRecord(sessionId: string, since: Date, historyId: number | null): Promise<boolean> {
  try {
    const db = await import('../db/unknownTurns.queries.js');
    for (let i = 0; i < DEBT_EVENT_READS; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, DEBT_EVENT_WAIT_MS));
      if (await db.protocolNeverInjectedEventOnRecord(sessionId, since, historyId)) return true;
    }
  } catch (err) {
    log.error({ err }, '[response] could not read whether an owed steer was recorded as never injected');
  }
  return false;
}

/**
 * Finish the response owed on a claimed row. READ-YOUR-OWN-RECORD: the pass
 * acts only on what it has read. A record that cannot be read ends the pass
 * with nothing done ('incomplete': the claim goes stale and the next pass,
 * counted against the cap, reads again); it used to repeat every step on a
 * guess.
 */
async function resumeResponse(
  claim: ClaimedResponseAct,
  /** Steps this process's own first pass carried out (the prompt retry). */
  doneHere: string[] = [],
): Promise<'completed' | 'incomplete' | 'nothing'> {
  const short = claim.sessionId.substring(0, 12);
  const claimedAt = Date.now();
  const db = await import('../db/unknownTurns.queries.js');
  const verdict = claim.act as Verdict | null;
  const isCheckin = claim.source === 'checkin';
  if (!owesResponse(verdict)) {
    await db.finishResponseAct(claim.historyId);
    return 'nothing';
  }
  let read: ResponseRecordRead | null;
  try {
    read = await db.getResponseRecord(claim.sessionId, claim.historyId);
  } catch (err) {
    log.error(
      { err },
      `[response] could not read what is on record for turn ${claim.historyId}; nothing is done until it can be`,
    );
    return 'incomplete';
  }
  if (!read) return 'nothing';
  const record = withDoneHere(read.record, doneHere, verdict.severity === 'high');
  const withdraw = async (alertOnRecord: boolean): Promise<'incomplete' | 'nothing'> => {
    const { notRescored } = await turnToActOn(claim.sessionId, claim.messageId, isCheckin);
    const withdrawn = await recordWithdrawal({
      sessionId: claim.sessionId,
      messageId: claim.messageId,
      historyId: claim.historyId,
      verdict,
      alertOnRecord,
      participant: !notRescored,
    });
    if (!withdrawn) return 'incomplete';
    await db.withdrawResponseAct(claim.historyId, STAFF_UNFLAGGED_REASON);
    log.warn(
      `[response] the response to turn ${claim.historyId} of ${short}... (${verdict.severity}) is not finished: ` +
        'staff unflagged the session after the turn',
    );
    return 'nothing';
  };
  if (read.unflaggedSince) {
    // The response was in fact made (only its "done" mark was lost): it is
    // closed as done. Saying "not finished because staff unflagged" would
    // be false.
    if (responseOnRecord(verdict, record)) {
      await db.finishResponseAct(claim.historyId);
      return 'nothing';
    }
    // The unflag stands: nothing more is done for the turn (no flag, no
    // alert row, no dashboard alert, no page, no steer, no work item), even
    // when nothing says staff had been alerted to it. That is then said on
    // the dashboards. The staff record FIRST; the row is closed only once it
    // is written (a row that said 'withdrawn' with nothing on any staff
    // surface was the failure, audit row 16): otherwise the claim stays open
    // and the next pass, counted against the cap, writes it.
    return withdraw(read.seenBeforeUnflag);
  }
  const at = await turnToActOn(claim.sessionId, claim.messageId, isCheckin);
  log.warn(
    `[response] finishing the response to turn ${claim.historyId} of ${short}... (${verdict.severity}, attempt ` +
      `${claim.resumes}): on record ${
        Object.entries(record)
          .filter(([, done]) => done === true)
          .map(([step]) => step)
          .join(', ') || 'nothing'
      }`,
  );
  const finished = await finishResponse({
    sessionId: claim.sessionId,
    messageId: claim.messageId,
    // The pipeline does not read the words of a turn whose verdict is given.
    content: at.content ?? '',
    isCheckin,
    channel: at.channel,
    live: at.live,
    verdict,
    // The reads above can be slow: the turn's age now, not at the claim.
    lateSeconds: Math.max(0, Math.round((claim.ageMs + Date.now() - claimedAt) / 1000)),
    turnAt: claim.turnAt,
    historyId: claim.historyId,
    record,
    participant: !at.notRescored,
  });
  if (finished.outcome === 'unflagged') {
    // The unflag landed while this pass ran. Was the turn's alert on record
    // by then? Unreadable: the claim stays, and the next pass finds the
    // unflag before it does anything.
    try {
      const after = await db.getResponseRecord(claim.sessionId, claim.historyId);
      return await withdraw(after?.seenBeforeUnflag === true);
    } catch (err) {
      log.error({ err }, `[response] could not close the response to turn ${claim.historyId} after a staff unflag`);
      return 'incomplete';
    }
  }
  if (finished.outcome === 'completed') {
    await db.finishResponseAct(claim.historyId);
    return 'completed';
  }
  if (finished.outcome === 'without_steer') {
    // Its staff record is written (settleSteer): only now does the row
    // change state, and not to 'done'.
    const reason = finished.reason ?? 'resumed_too_late';
    await db.finishResponseActWithoutSteer(claim.historyId, reason);
    log.error(
      `[response] the response to turn ${claim.historyId} of ${short}... (${verdict.severity}) is closed as ` +
        `${CLOSED_WITHOUT_STEER[reason]} (${reason}): its staff side was made, its steer was not`,
    );
    return 'completed';
  }
  // 'incomplete' or 'waiting': the claim stays; the next pass reads again.
  return 'incomplete';
}

/** A record read from the database, with what this process itself carried
 *  out counted as done. */
function withDoneHere(record: ResponseRecord, doneHere: string[], high: boolean): ResponseRecord {
  if (doneHere.length === 0) return record;
  const did = (step: string): boolean => doneHere.includes(step);
  return {
    ...record,
    steer: record.steer || did('steer'),
    ladder: record.ladder || did('ladder'),
    flag: record.flag || did('flag'),
    autoFlag: record.autoFlag || did('auto_flag'),
    respond: record.respond || did('respond'),
    page: record.page || did('page'),
    card: record.card || did('card'),
    // The card of a high turn's own pass is the HIGH card.
    ...(high && did('card') ? { highCard: true } : {}),
    respondActs: record.respondActs === true || did('respond_acts'),
    ...protocolHere(doneHere),
  };
}

/** What this process's passes did about the safety protocol, from the steps
 *  they carried out (crisisPipeline). */
function protocolHere(steps: string[]): Pick<ResponseRecord, 'protocolHere'> {
  if (steps.includes('protocol_sent')) return { protocolHere: 'sent' };
  return steps.includes('protocol_owed') ? { protocolHere: 'owed' } : {};
}

/**
 * Is everything the pipeline keeps a response owed for on record: the flag
 * event, the alert row and, for a high turn, the high-risk response? (The
 * ladder and the card are not part of the debt: see the pipeline's "what is
 * and is not closed". The safety-protocol steer of a high turn on a live
 * call is judged by the pass itself: settleSteer.) Exported for tests.
 */
export function responseOnRecord(verdict: Verdict | null, record: ResponseRecord): boolean {
  if (!verdict) return false;
  return record.flag && record.autoFlag && (verdict.severity !== 'high' || record.respond);
}

/** The staff-visible trace of a response closed without its steer. */
function steerEvent(
  input: { sessionId: string; messageId: number | null; historyId: number | null; lateSeconds: number },
  why: SteerNeverDeliveredReason,
  /** Of NOT_ON_RECORD, or safety_steer_never_injected: its owed steer was
   *  closed without being injected. */
  reason: (typeof NOT_ON_RECORD)[keyof typeof NOT_ON_RECORD]['event'] | 'safety_steer_never_injected',
): IntegrityEventInput {
  return {
    sessionId: input.sessionId,
    messageId: input.messageId,
    kind: 'pipeline_error_after_scoring',
    reason,
    detail: {
      ...(input.historyId === null ? {} : { history_id: input.historyId }),
      late_seconds: Math.max(0, Math.round(input.lateSeconds)),
      response: CLOSED_WITHOUT_STEER[why],
    },
  };
}

/**
 * Write the staff record that must exist BEFORE a response changes state.
 * True: go ahead. False: it could not be written now and is worth another
 * try, so the row stays 'acting' and the next pass writes it. A lost write is
 * counted either way, and it does not hold the row when:
 *   - this database refuses the event every time (`rejected`: a migration is
 *     missing) or its session or message row is gone (`parent_missing`: they
 *     were there when the turn was scored, and a deleted one does not come
 *     back): every later pass would fail the same way, and the row would end
 *     abandoned, with an urgent work item, for a reason that has nothing to
 *     do with it;
 *   - the session is a demo, sandbox or harness one: no backstop would ever
 *     take the row up again.
 * Never throws.
 */
async function recordFirst(event: IntegrityEventInput, participant: boolean): Promise<boolean> {
  let outcome: IntegrityInsertOutcome = 'unavailable';
  try {
    const { insertIntegrityEventOutcome } = await import('../db/sessionIntegrity.queries.js');
    outcome = await insertIntegrityEventOutcome(event);
  } catch (err) {
    log.error({ err }, `[response] could not record '${event.reason ?? event.kind}'`);
  }
  if (outcome === 'written') return true;
  noteSafetyWriteLost('integrity_event');
  return outcome !== 'unavailable' || !participant;
}

/** Staff-facing: the dashboards' notice when an unflag withdrew a response
 *  and nothing says staff had been alerted to its turn. */
export function responseWithdrawnNotice(severity: string): string {
  const turn = severity === 'high' || severity === 'medium' ? `a ${severity} risk turn` : 'a turn of unknown risk';
  return (
    `The rest of the response to ${turn} was withdrawn because staff unflagged this session after the turn. ` +
    "No alert for that turn's score is on record. Review the transcript."
  );
}

/**
 * The staff record of a response closed because a person unflagged the
 * session: the integrity event, and, when no alert for the turn was on record
 * before the unflag, a dashboard notice (they may never have seen the turn).
 * Answers whether the caller may close the row (recordFirst). Never throws.
 */
async function recordWithdrawal(input: {
  sessionId: string;
  messageId: number | null;
  historyId: number | null;
  verdict: Verdict;
  alertOnRecord: boolean;
  participant: boolean;
}): Promise<boolean> {
  const recorded = await recordFirst(
    {
      sessionId: input.sessionId,
      messageId: input.messageId,
      kind: 'pipeline_error_after_scoring',
      reason: 'response_not_finished_staff_unflagged',
      detail: {
        ...(input.historyId === null ? {} : { history_id: input.historyId }),
        ...(input.alertOnRecord ? {} : { alert_on_record: false }),
      },
    },
    input.participant,
  );
  // No row (historyId null): there is no later pass, so staff are told now.
  if ((recorded || input.historyId === null) && !input.alertOnRecord && input.participant) {
    try {
      const { emitHarnessStateNotice } = await import('./harnessStateNotice.js');
      emitHarnessStateNotice(
        input.sessionId,
        'response_withdrawn_no_alert',
        responseWithdrawnNotice(input.verdict.severity),
        { riskScore: Number.isFinite(input.verdict.riskScore) ? input.verdict.riskScore : null },
      );
    } catch (err) {
      log.error({ err }, '[response] could not send the staff notice of a withdrawn response');
    }
  }
  return recorded;
}

/**
 * The backstop's part: abandon the responses nobody could finish (and leave
 * their staff record), then claim and finish the ones gone stale. Runs
 * whatever the unknown-turn switch says. Returns how many were finished.
 * Never throws.
 */
export async function completeOwedResponses(): Promise<number> {
  let finished = 0;
  if (isPagerBlankedHarnessProcess()) return 0;
  const tick = beginSweepTick('owed_response_backstop');
  try {
    const db = await import('../db/unknownTurns.queries.js');
    try {
      // Two phases: claimed ('abandoning'), recorded for staff, then closed
      // ('abandoned'). A record that could not be written leaves the claim
      // open and the next pass writes it.
      const abandoned = await db.claimResponseAbandons(
        RESPONSE_MAX_AGE_MS / 1000,
        RESPONSE_MAX_RESUMES,
        RESPONSE_STALE_MS / 1000,
        RESCORE_EXPIRY_LOOKBACK_MS / 1000,
      );
      for (const turn of abandoned) {
        if (await noteResponseAbandoned(turn, 'turn')) await db.finishResponseAbandon(turn.historyId);
      }
    } catch (err) {
      tick.fail();
      log.error({ err }, '[response] could not end the responses nobody finished');
    }
    const owed = await db.claimResponseActs(
      RESCORE_BATCH,
      INSTANCE_ID,
      RESPONSE_STALE_MS / 1000,
      RESPONSE_MAX_AGE_MS / 1000,
      RESPONSE_MAX_RESUMES,
    );
    for (const claim of owed) {
      try {
        if ((await resumeResponse(claim)) === 'completed') finished++;
      } catch (err) {
        // Stays 'acting'; tried again when its claim is stale.
        log.error({ err }, `[response] finishing the response to turn ${claim.historyId} failed`);
      }
    }
  } catch (err) {
    tick.fail();
    log.error({ err }, '[response] could not look for responses still owed to scored turns');
  } finally {
    tick.end();
  }
  return finished;
}

/**
 * The staff record of a response that was given up: an integrity event on
 * the session and a care-team work item. Returns whether the record is made:
 * true when the event was written or the work item filed (or is open
 * already). False when neither could be: the caller then leaves the claim
 * open and the next pass tries again, so an abandonment is never only a log
 * line. Never throws.
 */
async function noteResponseAbandoned(turn: AbandonedResponse, kind: 'turn' | 'rescore'): Promise<boolean> {
  const short = turn.sessionId.substring(0, 12);
  const what = kind === 'rescore' ? 'the late score of turn' : 'turn';
  log.error(
    `[response] the response to ${what} ${turn.historyId} of ${short}... (${turn.severity ?? 'unknown'}) was NEVER ` +
      `completed (${turn.resumes} attempts, ${turn.reason}); recorded for review`,
  );
  let eventWritten = false;
  let itemOnFile = false;
  try {
    const { insertIntegrityEvent } = await import('../db/sessionIntegrity.queries.js');
    eventWritten =
      (await insertIntegrityEvent({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        kind: 'pipeline_error_after_scoring',
        reason: 'response_never_completed',
        detail: {
          history_id: turn.historyId,
          severity: turn.severity,
          attempts: turn.resumes,
          why: turn.reason,
          ...(kind === 'rescore' ? { late_score: true } : {}),
        },
      })) === true;
  } catch (err) {
    log.error({ err }, `[response] could not write the event for the abandoned response of turn ${turn.historyId}`);
  }
  try {
    const sourceId = `${turn.historyId}:response_never_completed`;
    const { enqueueWorkItem } = await import('./workQueue.service.js');
    const item = await enqueueWorkItem({
      itemType: 'crisis_flag',
      severity: 'urgent',
      title: `Review needed: the response to a ${turn.severity ?? 'risk'} turn did not complete`,
      detail: { reason: 'response_never_completed', severity: turn.severity, attempts: turn.resumes, why: turn.reason },
      sourceTable: 'risk_score_history',
      sourceId,
      sessionId: turn.sessionId,
    });
    // Null is "open already" or "could not be filed": read which.
    itemOnFile = item !== null || (await workItemOnFile('risk_score_history', sourceId));
  } catch (err) {
    log.error({ err }, `[response] could not file the work item for the abandoned response of turn ${turn.historyId}`);
  }
  return eventWritten || itemOnFile;
}

/** Is there a work item with this source key (in any status)? */
async function workItemOnFile(sourceTable: string, sourceId: string): Promise<boolean> {
  const { workItemExists } = await import('../db/workQueue.queries.js');
  return workItemExists('crisis_flag', sourceTable, sourceId);
}

// ---- turns that were never assessed (audit row 16, path d) ------------------
//
// A turn still owed a score when its re-score window closes is marked
// 'expired' on its row (or 'unavailable': its words are not stored). That
// used to be a log line. Now each such turn leaves, once:
//   - a `turn_never_assessed` integrity event on its session (shown in the
//     session's integrity panel and trace; migration 152 adds the kind), and
//     and
//   - ONE care-team work item per SESSION saying how many of its turns were
//     never risk-assessed (fileNeverAssessedItem): updated in place while it
//     is open, reopened with the new count if more turns expire after a
//     person closed it. One per turn buried the queue in an outage. The work
//     item needs no migration.
// Claimed on the row (`unknown_turn.review`), so one instance records each
// and a record interrupted by a restart is made by the next pass. A turn's
// claim is closed when its event is written or its session's item is on
// file; with neither it stays open.

/** Turns recorded per pass. */
const NEVER_ASSESSED_BATCH = 20;

/** Leave the staff record of unknown turns that ended without a score.
 *  Returns how many were recorded. Never throws. */
export async function noteNeverAssessedTurns(): Promise<number> {
  let noted = 0;
  try {
    if (isPagerBlankedHarnessProcess()) return 0;
    const db = await import('../db/unknownTurns.queries.js');
    const turns = await db.claimNeverAssessedTurns(
      NEVER_ASSESSED_BATCH,
      RESCORE_STALE_CLAIM_MS / 1000,
      RESCORE_EXPIRY_LOOKBACK_MS / 1000,
    );
    // One event per turn; ONE work item per session (below).
    const bySession = new Map<string, NeverAssessedTurn[]>();
    const eventWritten = new Set<number>();
    for (const turn of turns) {
      try {
        if (await noteNeverAssessed(turn)) eventWritten.add(turn.historyId);
      } catch (err) {
        log.error({ err }, `[rescore] could not write the event for never-assessed turn ${turn.historyId}`);
      }
      bySession.set(turn.sessionId, [...(bySession.get(turn.sessionId) ?? []), turn]);
    }
    for (const [sessionId, sessionTurns] of bySession) {
      let itemOnFile = false;
      try {
        itemOnFile = await fileNeverAssessedItem(sessionId, sessionTurns);
      } catch (err) {
        log.error({ err }, `[rescore] could not file the never-assessed item of ${sessionId.substring(0, 12)}...`);
      }
      for (const turn of sessionTurns) {
        // Recorded when its event is written or its session's item is on
        // file. With neither the claim goes stale and the next pass records
        // the turn.
        if (!itemOnFile && !eventWritten.has(turn.historyId)) continue;
        try {
          await db.finishNeverAssessedNote(turn.historyId);
          noted++;
        } catch (err) {
          log.error({ err }, `[rescore] could not close the never-assessed record of turn ${turn.historyId}`);
        }
      }
    }
  } catch (err) {
    log.error({ err }, '[rescore] could not look for turns that were never assessed');
  }
  return noted;
}

/** The per-turn part of the record: the log line and the integrity event.
 *  Returns whether the event was written. */
async function noteNeverAssessed(turn: NeverAssessedTurn): Promise<boolean> {
  const short = turn.sessionId.substring(0, 12);
  log.error(
    `[rescore] turn ${turn.historyId} of ${short}... was NEVER risk-assessed (${turn.state}: ` +
      `${turn.reason ?? 'no reason recorded'}); recorded for review`,
  );
  const { insertIntegrityEvent } = await import('../db/sessionIntegrity.queries.js');
  // False when the kind is not allowed yet (migration 152 not applied) or
  // the write failed; it logs loudly itself. The work item does not depend
  // on it.
  const written = await insertIntegrityEvent({
    sessionId: turn.sessionId,
    messageId: turn.messageId,
    kind: 'turn_never_assessed',
    reason: neverAssessedReason(turn),
    detail: {
      history_id: turn.historyId,
      need: turn.need,
      floored: turn.floored,
      age_seconds: turn.ageSeconds,
    },
  });
  return written === true;
}

function neverAssessedReason(turn: NeverAssessedTurn): string {
  return turn.state === 'unavailable' ? 'words_not_stored' : 'not_rescored_in_time';
}

/** Source key of a session's one "never risk-assessed" work item. */
export function neverAssessedItemSourceId(sessionId: string): string {
  return `${sessionId}:turns_never_assessed`;
}

/**
 * ONE care-team work item per SESSION, saying how many of its turns were
 * never risk-assessed. During an assessor outage every needed turn of every
 * live session expires; one urgent item per turn would bury the queue. The
 * item is updated, not duplicated: while it is open or acked its count is
 * rewritten in place (no second notification); after a person has closed it,
 * a further turn that expires reopens it with the new count.
 */
async function fileNeverAssessedItem(sessionId: string, turns: NeverAssessedTurn[]): Promise<boolean> {
  const db = await import('../db/unknownTurns.queries.js');
  let total = turns.length;
  let floored = turns.filter((t) => t.floored).length;
  try {
    const counted = await db.countNeverAssessedTurns(sessionId);
    if (counted.turns >= total) ({ turns: total, floored } = counted);
  } catch (err) {
    log.error({ err }, `[rescore] could not count the never-assessed turns of ${sessionId.substring(0, 12)}...`);
  }
  const reasons = [...new Set(turns.map(neverAssessedReason))].sort();
  const title =
    total === 1
      ? 'Review needed: a participant turn was never risk-assessed'
      : `Review needed: ${total} participant turns in this session were never risk-assessed`;
  const detail = {
    reason: `turn_never_assessed:${reasons.join('+')}`,
    turns: total,
    floored,
  };
  const sourceTable = 'therapy_sessions';
  const sourceId = neverAssessedItemSourceId(sessionId);
  const { enqueueWorkItem } = await import('./workQueue.service.js');
  const item = await enqueueWorkItem({
    itemType: 'crisis_flag',
    severity: 'urgent',
    title,
    detail,
    sourceTable,
    sourceId,
    sessionId,
    reopen: true,
  });
  if (item) return true;
  // enqueueWorkItem never throws; null is "open already" or "could not be
  // filed" (it logs which). Open already: its count is brought up to date.
  const { refreshOpenWorkItem } = await import('../db/workQueue.queries.js');
  const refreshed = await refreshOpenWorkItem({ itemType: 'crisis_flag', sourceTable, sourceId, title, detail });
  if (!refreshed) {
    log.warn(`[rescore] the never-assessed work item of ${sessionId.substring(0, 12)}... is not on file`);
  }
  return refreshed !== null;
}
