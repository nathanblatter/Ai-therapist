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
import { refreshSafetySwitches, unknownTurnFloorOn } from './unknownTurnFloor.js';
import type {
  ClaimedRescore,
  ClaimedRescoreAct,
  AbandonedResponse,
  ClaimedResponseAct,
  NeverAssessedTurn,
  ResponseRecord,
  ResponseRecordRead,
} from '../db/unknownTurns.queries.js';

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
      // A person unflagged the session after the late score was recorded:
      // its response is not finished behind their back.
      await db.endRescoreAct(input.historyId, STAFF_UNFLAGGED_REASON);
      log.warn(
        `[rescore] the response to the late score of turn ${input.historyId} of ${short}... is not finished: ` +
          'staff unflagged the session after it was scored',
      );
      await noteResponseWithdrawn(input.sessionId, input.messageId, input.historyId);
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
  if (result.steerNotDeliveredLate) {
    await noteSteerNotDelivered(input.sessionId, input.messageId, input.historyId, input.lateSeconds);
  }
  await db.finishRescoreAct(input.historyId);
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
// pass acts only on what it has read of its own record, and does nothing
// for a session a person unflagged after the turn (the row then says
// 'withdrawn', with the reason). The response to a LATE score (a re-scored
// unknown turn) is resumed under the same cap and the same rules
// (actOnRescore, claimRescoreActAbandons). Never for a demo, sandbox or harness session (the claim's
// guards), and never in a pager-blanked harness process.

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
    const failedAt = Date.now();
    const timer = setTimeout(() => void completeResponseNow(owed, failedAt), delayMs);
    if (typeof timer.unref === 'function') timer.unref();
  } catch (err) {
    log.error({ err }, '[response] could not schedule finishing a response');
  }
}

/** Exported for tests: what the timer of scheduleResponseCompletion runs.
 *  `failedAt`: when the first pass ended (ms). */
export async function completeResponseNow(
  owed: OwedResponse,
  failedAt: number = Date.now() - RESPONSE_RETRY_DELAY_MS,
): Promise<'completed' | 'incomplete' | 'nothing'> {
  const short = owed.sessionId.substring(0, 12);
  try {
    if (!owesResponse(owed.verdict)) return 'nothing';
    const db = await import('../db/unknownTurns.queries.js');
    if (owed.historyId !== null) {
      const claim = await db.claimResponseActFor(owed.historyId, INSTANCE_ID, RESPONSE_FRESH_CLAIM_S);
      // Finished meanwhile, or another instance has it.
      if (!claim) return 'nothing';
      // What this process's own first pass carried out counts as done too:
      // the rows that would say so may be what the database lost.
      return await resumeResponse(claim, owed.doneSteps);
    }
    // No row: nothing on record can be tied to the turn, so the record is
    // what the first pass itself carried out. A step it did not carry out
    // (it failed, it was not reached, or its rule said no) is not "on
    // record": in particular the flag counts only when this turn's flag was
    // written, so a turn that did not flag is not forced down the flag
    // branch.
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
    };
    const turnAt = new Date(failedAt);
    // A person unflagged the session since: nothing is finished behind
    // their back. A failed read throws: nothing is done on a guess.
    if (await db.sessionUnflaggedSince(owed.sessionId, turnAt)) {
      // (nothing was left to finish: no record of something not done)
      if (responseOnRecord(owed.verdict, record)) return 'nothing';
      log.warn(`[response] the response to a turn of ${short}... is not finished: staff unflagged the session since`);
      await noteResponseWithdrawn(owed.sessionId, owed.messageId === null ? null : Number(owed.messageId), null);
      return 'nothing';
    }
    const at = await turnToActOn(
      owed.sessionId,
      owed.messageId === null ? null : Number(owed.messageId),
      owed.source === 'checkin',
    );
    // No "never a demo or harness session" check here: that rule is for a
    // live server picking up stored rows. This runs in the process that
    // scored the turn, whatever kind of session it is.
    const outcome = await finishResponse({
      sessionId: owed.sessionId,
      messageId: owed.messageId === null ? null : Number(owed.messageId),
      content: owed.content,
      isCheckin: owed.source === 'checkin',
      channel: owed.channel,
      live: at.live,
      verdict: owed.verdict,
      lateSeconds: Math.max(0, Math.round((Date.now() - failedAt) / 1000)),
      turnAt,
      record,
    });
    if (outcome === 'incomplete') {
      log.error(
        `[response] LOST SAFETY RESPONSE: the response to a turn of ${short}... (${owed.verdict.severity}) could not ` +
          'be finished and the turn has no risk row to finish it from',
      );
    }
    return outcome;
  } catch (err) {
    log.error({ err }, `[response] finishing the response to a turn of ${short}... failed; the backstop tries again`);
    return 'incomplete';
  }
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
}): Promise<'completed' | 'incomplete'> {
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
      },
    },
  );
  if ((result.responseIncomplete?.length ?? 0) > 0) {
    log.error(
      `[response] the response to a turn of ${short}... is still incomplete (${result.responseIncomplete?.join(', ')})`,
    );
    return 'incomplete';
  }
  // The response is closed, and a steer it owed was never made: the turn was
  // no longer the live conversation's when the response was resumed. Said
  // to staff, once (a pass that is not the last says nothing).
  if (result.steerNotDeliveredLate) {
    await noteSteerNotDelivered(input.sessionId, input.messageId, input.historyId ?? null, input.lateSeconds);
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
  return 'completed';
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
  const record = withDoneHere(read.record, doneHere);
  if (read.unflaggedSince) {
    // The response was in fact made (only its "done" mark was lost): it is
    // closed as done. Saying "not finished because staff unflagged" would
    // be false.
    if (responseOnRecord(verdict, record)) {
      await db.finishResponseAct(claim.historyId);
      return 'nothing';
    }
    // A person unflagged the session after the turn was said. Whether or
    // not the turn's flag is on record, nothing more is done for it: no
    // alert row, no dashboard alert, no page, no steer, no work item. The
    // row says why.
    await db.withdrawResponseAct(claim.historyId, STAFF_UNFLAGGED_REASON);
    log.warn(
      `[response] the response to turn ${claim.historyId} of ${short}... (${verdict.severity}) is not finished: ` +
        'staff unflagged the session after the turn',
    );
    await noteResponseWithdrawn(claim.sessionId, claim.messageId, claim.historyId);
    return 'nothing';
  }
  const at = await turnToActOn(claim.sessionId, claim.messageId, isCheckin);
  log.warn(
    `[response] finishing the response to turn ${claim.historyId} of ${short}... (${verdict.severity}, attempt ` +
      `${claim.resumes}): on record ${
        Object.entries(record)
          .filter(([, done]) => done)
          .map(([step]) => step)
          .join(', ') || 'nothing'
      }`,
  );
  const outcome = await finishResponse({
    sessionId: claim.sessionId,
    messageId: claim.messageId,
    // The pipeline does not read the words of a turn whose verdict is given.
    content: at.content ?? '',
    isCheckin,
    channel: at.channel,
    live: at.live,
    verdict,
    lateSeconds: Math.max(0, Math.round(claim.ageMs / 1000)),
    turnAt: claim.turnAt,
    historyId: claim.historyId,
    record,
  });
  if (outcome === 'completed') await db.finishResponseAct(claim.historyId);
  return outcome;
}

/** A record read from the database, with what this process itself carried
 *  out counted as done. */
function withDoneHere(record: ResponseRecord, doneHere: string[]): ResponseRecord {
  if (doneHere.length === 0) return record;
  const did = (step: string): boolean => doneHere.includes(step);
  return {
    steer: record.steer || did('steer'),
    ladder: record.ladder || did('ladder'),
    flag: record.flag || did('flag'),
    autoFlag: record.autoFlag || did('auto_flag'),
    respond: record.respond || did('respond'),
    page: record.page || did('page'),
    card: record.card || did('card'),
    respondActs: record.respondActs === true || did('respond_acts'),
  };
}

/**
 * Is everything the pipeline keeps a response owed for on record: the flag
 * event, the alert row and, for a high turn, the high-risk response? (The
 * steer, the ladder and the card are not part of the debt: see the pipeline's
 * "what is and is not closed".) Exported for tests.
 */
export function responseOnRecord(verdict: Verdict | null, record: ResponseRecord): boolean {
  if (!verdict) return false;
  return record.flag && record.autoFlag && (verdict.severity !== 'high' || record.respond);
}

/** The staff-visible trace of a steer a resumed response did not make
 *  because it was resumed too late. Best-effort. */
async function noteSteerNotDelivered(
  sessionId: string,
  messageId: number | null,
  historyId: number | null,
  lateSeconds: number,
): Promise<void> {
  try {
    const { insertIntegrityEvent } = await import('../db/sessionIntegrity.queries.js');
    await insertIntegrityEvent({
      sessionId,
      messageId,
      kind: 'pipeline_error_after_scoring',
      reason: 'steer_not_delivered_resumed_too_late',
      detail: {
        ...(historyId === null ? {} : { history_id: historyId }),
        late_seconds: Math.max(0, Math.round(lateSeconds)),
      },
    });
  } catch (err) {
    log.error({ err }, '[response] could not record that a steer was never delivered');
  }
}

/** The staff-visible trace of a response closed because a person unflagged
 *  the session. Best-effort: the row's own mark is the record. */
async function noteResponseWithdrawn(
  sessionId: string,
  messageId: number | null,
  historyId: number | null,
): Promise<void> {
  try {
    const { insertIntegrityEvent } = await import('../db/sessionIntegrity.queries.js');
    await insertIntegrityEvent({
      sessionId,
      messageId,
      kind: 'pipeline_error_after_scoring',
      reason: 'response_not_finished_staff_unflagged',
      detail: { ...(historyId === null ? {} : { history_id: historyId }) },
    });
  } catch (err) {
    log.error({ err }, '[response] could not record that a response was closed after a staff unflag');
  }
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
