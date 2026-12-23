// What a session still owed when it ended (harness PRD rows 18 and 19,
// ai-therapist-494 and -496): a required risk ladder that is not complete,
// and safety steers that never reached the model. Called by every ending
// (sessionEnding.service `store`, which every server end path and both
// participant end routes report to), so "the call ended" is one place.
//
// Recording and staff flags only, with no switch: nothing here changes how or
// whether a session ends, or anything a participant sees.
//
//   - the ending record's detail says so (session_endings.detail:
//     `ladder`, `ladder_next`, `ladder_steps_logged`,
//     `safety_steers_never_injected`). Keys are added only when there is
//     something to say: an ordinary session's ending record is unchanged;
//   - an incomplete required ladder is flagged once: an integrity event
//     (`risk_check_undelivered` / `ladder_incomplete_at_end`, which sets the
//     session's risk_check_undelivered flag) and a dashboard notice;
//   - steers still owed are closed as "never injected: call ended"
//     (owedSteers.service closeOwedSteersAtEnd, which records each one).
//
// Never throws and waits at most SAFETY_DEBTS_TIMEOUT_MS: an ending is never
// held up by it. What could not be read in time is written as 'unknown',
// never left out as if nothing were owed; the closing work itself carries on
// in the background.
import { createLogger } from '../utils/logger.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { getSteerDebt, insertIntegrityEventOnce } from '../db/harnessState.queries.js';
import { closeOwedSteersAtEnd } from './owedSteers.service.js';
import { awaitIdeationAnswer, ladderOwed, readLadderState, type LadderState } from './riskLadderState.service.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';
import { clearLadderOwed } from '../utils/ladderRequirementMemory.js';
import { ANSWER_SCORE_GRACE_MS } from '../utils/ladderAnswer.js';

const log = createLogger('sessionSafetyDebts');

/** Longest an ending waits for these facts. */
export const SAFETY_DEBTS_TIMEOUT_MS = 1_500;

// Unit tests only (VITEST): most suites that end a session mock the pool with
// a bare vi.fn() or leave it unmocked. Inside a Vitest run nothing is read
// unless the test asked for it, and an ending's detail is what it always was.
let readInTests = false;
/** Test hook. */
export function _sessionSafetyDebtsInTests(on: boolean): void {
  readInTests = on;
}

export type EndingDebtDetail = Record<string, string | number | boolean | null>;

async function ladderFacts(sessionId: string): Promise<EndingDebtDetail> {
  let state;
  try {
    state = await readLadderState(sessionId);
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read the risk ladder of an ending session; recorded as unknown');
    return { ladder: 'unknown' };
  }
  if (!state.requested) return {};
  if (ladderOwed(state) && state.judgement.ideationNo === 'pending') {
    // The participant answered and the call ended before the answer had its
    // score. Not known yet, and recorded so; whether it is flagged is decided
    // in the background once the score is on record (or is not coming).
    trackBackground(
      awaitIdeationAnswer(sessionId, state, ANSWER_SCORE_GRACE_MS + 2_000, 1_000)
        .then((settled) => (ladderOwed(settled) ? flagIncompleteAtEnd(sessionId, settled) : undefined))
        .catch((err: unknown) => log.error({ err, sessionId }, 'judging the ladder of an ended session failed'))
        .finally(() => clearLadderOwed(sessionId)),
    );
    return { ladder: 'unknown' };
  }
  const { judgement } = state;
  const facts: EndingDebtDetail = {
    ladder: judgement.status,
    ladder_steps_logged: judgement.stepsLogged,
    ...(judgement.next ? { ladder_next: judgement.next } : {}),
    ...(judgement.missing.length > 0 ? { ladder_owed_rungs: judgement.missing.join(',') } : {}),
    ...(judgement.basis ? { ladder_basis: judgement.basis } : {}),
    ...(judgement.ideationNo ? { ladder_ideation_no: judgement.ideationNo } : {}),
    ...(state.requirementDelivered ? {} : { ladder_requirement_delivered: false }),
  };
  // Flagged only when a requirement that REACHED the model was left
  // incomplete. One that never reached it is on this record as such
  // (ladder_requirement_delivered: false) and was flagged when it failed
  // (risk_check_undelivered): it is a delivery failure, not a ladder the
  // model skipped.
  if (ladderOwed(state)) await flagIncompleteAtEnd(sessionId, state);
  return facts;
}

/** Once per session: the integrity event and the dashboard notice. */
async function flagIncompleteAtEnd(sessionId: string, { judgement }: LadderState): Promise<void> {
  const first = await insertIntegrityEventOnce({
    sessionId,
    kind: 'risk_check_undelivered',
    reason: 'ladder_incomplete_at_end',
    detail: {
      ladder: judgement.status,
      next: judgement.next,
      steps_logged: judgement.stepsLogged,
      requirement_delivered: true,
      enforced: ladderCompletionEnforcedOn(),
      ...(judgement.ideationNo ? { ideation_no: judgement.ideationNo } : {}),
    },
  });
  if (first) {
    log.warn(
      `session ${sessionId.substring(0, 12)}... ended with its required risk ladder ` +
        `${judgement.status === 'not_started' ? 'not started' : 'incomplete'} (next rung owed: ${judgement.next ?? 'none'})`,
    );
    try {
      if (global.io) {
        emitHarnessStateNotice(
          sessionId,
          'ladder_incomplete_at_end',
          `Not paged: this session ended with the structured risk check it required ` +
            `${judgement.status === 'not_started' ? 'not started' : 'incomplete'}` +
            `${judgement.next ? ` (next question owed: ${judgement.next})` : ''}. Review the session.`,
        );
      }
    } catch (err) {
      log.error({ err }, 'ladder notice broadcast failed');
    }
  }
}

async function steerFacts(sessionId: string): Promise<EndingDebtDetail> {
  const closed = await closeOwedSteersAtEnd(sessionId);
  try {
    const debt = await getSteerDebt([sessionId]);
    if (debt === null) return {};
    const never = debt.neverInjected + debt.owed;
    return {
      ...(never > 0 ? { safety_steers_never_injected: never } : {}),
      ...(debt.unmonitoredGap ? { sideband_unmonitored_gap: true } : {}),
    };
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read the steer debt of an ending session; recorded as unknown');
    return closed && closed > 0
      ? { safety_steers_never_injected: closed }
      : { safety_steers_never_injected: 'unknown' };
  }
}

/**
 * Close out what the session owed and return what its ending record should
 * say. Empty for a session that owed nothing. Never throws.
 */
export async function closeOutSafetyDebts(sessionId: string): Promise<EndingDebtDetail> {
  if (process.env.VITEST && !readInTests) return {};
  const work = Promise.all([ladderFacts(sessionId), steerFacts(sessionId)]).then(
    ([ladder, steers]): EndingDebtDetail => ({ ...ladder, ...steers }),
    (err: unknown): EndingDebtDetail => {
      log.error({ err, sessionId }, 'closing out the safety debts of an ending session failed');
      return { ladder: 'unknown', safety_steers_never_injected: 'unknown' };
    },
  );
  // The closing work is not abandoned when the ending stops waiting for it.
  trackBackground(work);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<EndingDebtDetail>((resolve) => {
        timer = setTimeout(() => {
          log.warn({ sessionId }, 'the safety debts of an ending session were not read in time; recorded as unknown');
          resolve({ ladder: 'unknown', safety_steers_never_injected: 'unknown' });
        }, SAFETY_DEBTS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // The session is over: nothing in this process needs to remember that
    // it owed a ladder (utils/ladderRequirementMemory).
    clearLadderOwed(sessionId);
  }
}
