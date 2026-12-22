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
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../utils/logger.js';
import { isPagerBlankedHarnessProcess } from '../utils/pagerBlankedProcess.js';
import { refreshSafetySwitches, unknownTurnFloorOn } from './unknownTurnFloor.js';
import type { ClaimedRescore, ClaimedRescoreAct } from '../db/unknownTurns.queries.js';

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
    try {
      // Background work: it may wait for a fresh reading of the switch.
      await refreshSafetySwitches();
      if (!unknownTurnFloorOn()) return done;
      listenForRecovery();
      const db = await import('../db/unknownTurns.queries.js');
      // First the responses owed to turns already re-scored (a process
      // stopped between recording a medium or high score and acting on it).
      try {
        const owed = await db.claimRescoreActs(
          RESCORE_BATCH,
          INSTANCE_ID,
          RESCORE_STALE_CLAIM_MS / 1000,
          RESCORE_EXPIRY_LOOKBACK_MS / 1000,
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
        log.error({ err }, '[rescore] could not expire old re-scores');
      }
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
      log.error({ err }, '[rescore] pass failed; the debts stay on their rows for the next one');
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
  /** A response resumed after a restart: was a page already asked for? */
  resumed: boolean;
}): Promise<void> {
  const short = input.sessionId.substring(0, 12);
  const db = await import('../db/unknownTurns.queries.js');
  let pageOnRecord = false;
  if (input.resumed) {
    try {
      pageOnRecord = await db.rescorePageOnRecord(input.sessionId, input.historyId);
    } catch (err) {
      // Not knowing is not "already paged": the paging layer's own fold is
      // then the only guard against a repeat.
      log.error({ err }, `[rescore] could not check for an earlier page for turn ${input.historyId}`);
    }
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
      pageOnRecord,
    },
  });
  // The pipeline never throws: a response that failed inside it comes back as
  // an error result, and the turn then stays 'acting' for the next pass.
  if (result.assessmentStatus === 'unscored_error' && result.severity === 'none') {
    throw new Error('the pipeline could not respond to the late score');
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
