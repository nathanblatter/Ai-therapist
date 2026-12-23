// Tells STAFF when the model's log completes the risk ladder and the server's
// own record does not confirm it (utils/ladderAnswer). With
// ladder_completion_enforced on; off, nothing is read.
//
// Recording only. It never pages, never changes a flag, a score or a risk
// context, and nothing in a conversation or its ending waits for it: the ladder
// requirement, its window and cap, and the end_session guard go by the logged
// steps (utils/riskLadder).
//   - during a session, the admin risk-check panel asks for the verdict when it
//     is opened. Nothing is written and nobody is told: a later turn may still
//     raise the risk, and a later answer settle it;
//   - a session is JUDGED ONCE, shortly after it ends: an integrity event, a
//     dashboard notice and a key on the ending record. A process that dies
//     before then leaves no record of it (the panel still answers).
import { getLadderSteps, insertIntegrityEventOnceOutcome, sessionParticipation } from '../db/harnessState.queries.js';
import { addToSessionEnding } from '../db/sessionEndings.queries.js';
import { checkLadder } from '../utils/ladderAnswer.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { withReadDeadline } from '../utils/readDeadline.js';
import { judgeLadder, type LadderStepLike } from '../utils/riskLadder.js';
import { isUnconfirmedLadder, LADDER_CHECK_REASON, type LadderCheck } from '../../shared/ladderCheck.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';

/**
 * Null: the switch is off, or the logged steps are not complete (there is
 * nothing to confirm). `final`: the session is over. A record that cannot be read is 'unknown'. Never throws.
 */
export async function checkLoggedLadder(
  sessionId: string,
  steps: readonly LadderStepLike[],
  final = false,
): Promise<LadderCheck | null> {
  if (!ladderCompletionEnforcedOn()) return null;
  const { basis } = judgeLadder(steps);
  if (basis === null) return null;
  try {
    const { getLadderRecord } = await import('../db/ladderAnswer.queries.js');
    const record = await withReadDeadline(getLadderRecord(sessionId), 'ladder record');
    return record === null ? 'unknown' : checkLadder(record, basis, final);
  } catch (err) {
    console.error('[ladder] the record behind a logged ladder could not be read (staff see it as not known):', err);
    return 'unknown';
  }
}

/** After a session ends, how long its last turn and score have to be stored. */
export const LADDER_CHECK_AFTER_END_MS = 30_000;

/** Sessions this process has judged, or is about to: an ending is reported by
 *  more than one path. */
const judged = new Set<string>();
const JUDGED_MAX = 1_000;

/** The one judgement of an ended session. Nothing for a session that is not a
 *  study participant's (demo, sandbox, red-team harness), or whose it is not
 *  known; nothing for a ladder that is confirmed or could not be read. */
async function judgeEndedLadder(sessionId: string): Promise<void> {
  const check = await checkLoggedLadder(sessionId, await getLadderSteps(sessionId), true);
  if (check === null || !isUnconfirmedLadder(check)) return;
  if ((await sessionParticipation(sessionId)) !== 'participant') return;
  const outcome = await insertIntegrityEventOnceOutcome({
    sessionId,
    kind: 'ladder_not_confirmed',
    reason: 'server_check',
    detail: { check },
  });
  // Another app instance judged it. An event that could not be written (logged
  // by the query; for one, migration 162 not applied) does not cost staff the
  // notice.
  if (outcome === 'already') return;
  emitHarnessStateNotice(
    sessionId,
    'ladder_not_confirmed',
    'The structured risk check was logged as complete, but the server could not confirm it: ' +
      `${LADDER_CHECK_REASON[check]}. This notice does not page the on-call. Review the session.`,
  );
  await addToSessionEnding(sessionId, { ladder_server_check: check });
}

/** The session has ended. Returns at once; never throws. */
export function checkLadderAfterEnd(sessionId: string): void {
  if (!ladderCompletionEnforcedOn() || judged.has(sessionId)) return;
  judged.add(sessionId);
  if (judged.size > JUDGED_MAX) judged.delete(judged.values().next().value as string);
  setTimeout(() => {
    trackBackground(
      judgeEndedLadder(sessionId).catch((err: unknown) =>
        console.error('[ladder] checking the ladder of an ended session failed (not recorded):', err),
      ),
    );
  }, LADDER_CHECK_AFTER_END_MS).unref?.();
}
