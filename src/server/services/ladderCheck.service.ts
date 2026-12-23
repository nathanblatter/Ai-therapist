// Tells STAFF when the model's log completes the risk ladder and the server's
// own record does not confirm it (utils/ladderAnswer). With
// ladder_completion_enforced on; off, nothing is read.
//
// Recording only. It never pages, never changes a flag, a score or a risk
// context, and nothing waits for it: the ladder requirement, its window and
// cap, and the end_session guard go by the logged steps (utils/riskLadder).
//   - after a turn's own safety work: a background check, and one integrity
//     event and one dashboard notice per session at most;
//   - at the end of a session: the same, and the ending record says what was
//     found (`ladder_server_check`);
//   - the admin risk-check panel asks for it when it is opened.
import { getLadderSteps, insertIntegrityEventOnceOutcome } from '../db/harnessState.queries.js';
import { ANSWER_SCORE_GRACE_MS, checkLadder } from '../utils/ladderAnswer.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { withReadDeadline } from '../utils/readDeadline.js';
import { judgeLadder, type LadderStepLike } from '../utils/riskLadder.js';
import { LADDER_CHECK_REASON, type LadderCheck } from '../../shared/ladderCheck.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';

/**
 * Null: the switch is off, or the logged steps are not complete (there is
 * nothing to confirm). A record that cannot be read is 'unknown'. Never throws.
 */
export async function checkLoggedLadder(
  sessionId: string,
  steps: readonly LadderStepLike[],
  opts: { ended?: boolean; deadlineMs?: number } = {},
): Promise<LadderCheck | null> {
  if (!ladderCompletionEnforcedOn()) return null;
  const { basis } = judgeLadder(steps);
  if (basis === null) return null;
  try {
    const { getLadderRecord } = await import('../db/ladderAnswer.queries.js');
    const record = await withReadDeadline(getLadderRecord(sessionId), 'ladder record', opts.deadlineMs);
    return record === null ? 'unknown' : checkLadder(record, basis, opts.ended);
  } catch (err) {
    console.error('[ladder] the record behind a logged ladder could not be read (staff see it as not known):', err);
    return 'unknown';
  }
}

/** Sessions this process has reported: the background check stops there. */
const reported = new Set<string>();
const REPORTED_MAX = 1_000;

/** Once per session, whichever path finds it first: the event and the notice.
 *  Nothing for a ladder that is confirmed, or not yet known. An event that
 *  cannot be written (a failed write, or migration 162 not applied; logged by
 *  the query) does not cost staff the notice: it then goes once per process. */
async function report(sessionId: string, check: LadderCheck | null): Promise<void> {
  if (check === null || check === 'confirmed' || check === 'pending' || check === 'unknown') return;
  const outcome = await insertIntegrityEventOnceOutcome({
    sessionId,
    kind: 'ladder_not_confirmed',
    reason: 'server_check',
    detail: { check },
  });
  const told = reported.has(sessionId);
  reported.add(sessionId);
  if (reported.size > REPORTED_MAX) reported.delete(reported.values().next().value as string);
  if (told || outcome === 'already') return;
  emitHarnessStateNotice(
    sessionId,
    'ladder_not_confirmed',
    'Not paged: the structured risk check was logged as complete, but the server could not confirm it: ' +
      `${LADDER_CHECK_REASON[check]}. Review the session.`,
  );
}

const checking = new Set<string>();

/** After a turn's own safety work. Returns at once; never throws. */
export function checkLadderInBackground(sessionId: string): void {
  if (!ladderCompletionEnforcedOn() || checking.has(sessionId) || reported.has(sessionId)) return;
  checking.add(sessionId);
  trackBackground(
    (async () => report(sessionId, await checkLoggedLadder(sessionId, await getLadderSteps(sessionId))))()
      .catch((err: unknown) => console.error('[ladder] checking a logged ladder failed (not recorded):', err))
      .finally(() => checking.delete(sessionId)),
  );
}

/** Longest the ending record waits for the check, beside its other reads. */
const AT_END_DEADLINE_MS = 700;

/**
 * For the ending record: what the check found, or null when there is nothing to
 * say (off, not complete, confirmed). Reported in the background; a score still
 * on its way is looked at once more when it is due. Never throws.
 */
export async function checkLadderAtEnd(sessionId: string): Promise<LadderCheck | null> {
  if (!ladderCompletionEnforcedOn()) return null;
  try {
    const steps = await withReadDeadline(getLadderSteps(sessionId), 'ladder steps', AT_END_DEADLINE_MS);
    const check = await checkLoggedLadder(sessionId, steps, { ended: true, deadlineMs: AT_END_DEADLINE_MS });
    trackBackground(
      (async () => {
        if (check !== 'pending' && check !== 'unknown') return report(sessionId, check);
        await new Promise((resolve) => setTimeout(resolve, ANSWER_SCORE_GRACE_MS + 1_000));
        return report(sessionId, await checkLoggedLadder(sessionId, steps, { ended: true }));
      })().catch((err: unknown) => console.error('[ladder] checking the ladder of an ended session failed:', err)),
    );
    return check === 'confirmed' ? null : check;
  } catch (err) {
    console.error('[ladder] the ladder of an ending session could not be checked:', err);
    return 'unknown';
  }
}
