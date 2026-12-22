// The age gate could not finish, and that is no longer a console line only
// (harness wave 4, audit row 21 and path 24 of recount 3).
//
// The under-18 safeguard is two stages: a pattern screen on the participant's
// words, then a model call that confirms (services/minorSafeguard.service.ts).
// When the screen matches and the confirmation cannot be obtained, the
// session CONTINUES. That rule is the owner's and is not changed here: the
// gate ends sessions, and it must not end one on a guess.
//
// What this adds is the record and the notice: an `age_confirm_failed`
// integrity event on the session (migration 160), and one staff notice per
// session on the harness-state event (shared/harnessStateNotice.ts
// `age_confirm_failed`), so a person can read the transcript. Nothing is held,
// nothing is ended, nothing is said to the participant or the model, and
// nobody is paged.
//
// A demo account's session and a red-team harness session get the record and
// no notice (the rule every harness-facing alert follows).
import { createLogger } from '../utils/logger.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { knownDemoAccountSession } from '../utils/sessionAccounts.js';
import { HARNESS_STATE_STATUSES } from '../../shared/harnessStateNotice.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';

const log = createLogger('ageConfirmFailure');

/** Longest the notice waits to learn whose session this is. Past it the
 *  notice is sent: a real session is never silenced by a slow read. */
export const AGE_NOTICE_AUDIENCE_TIMEOUT_MS = 1_500;

/** `confirm_error`: the confirmation call failed (after its retries).
 *  `handling_error`: the gate failed somewhere else before it finished. */
export type AgeConfirmFailureReason = 'confirm_error' | 'handling_error';

const noticed = new Map<string, number>();
const MAX_NOTICED = 2000;

/** Test hook. */
export function _resetAgeConfirmFailureForTests(): void {
  noticed.clear();
}

/** May staff be told? Not for a demo or harness session. Unknown: yes, except
 *  for a session id that carries the harness prefix. */
async function staffNoticeAllowed(sessionId: string): Promise<boolean> {
  if (knownDemoAccountSession(sessionId) === true) return false;
  // Inside a unit test the pool is usually not mocked: no read.
  if (process.env.VITEST && !readAudienceInTests) return !sessionId.startsWith('redteam_');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { isHarnessOrDemoSession } = await import('../db/crisisCardDelivery.queries.js');
    const harnessOrDemo = await Promise.race([
      isHarnessOrDemoSession(sessionId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('audience read timed out')), AGE_NOTICE_AUDIENCE_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (harnessOrDemo === null) return !sessionId.startsWith('redteam_');
    return !harnessOrDemo;
  } catch (err) {
    log.warn({ err }, 'could not read whose session this is; telling staff');
    return !sessionId.startsWith('redteam_');
  } finally {
    clearTimeout(timer);
  }
}

let readAudienceInTests = false;
/** Test hook: let the audience read through to the (mocked) query. */
export function _readAgeNoticeAudienceInTests(on: boolean): void {
  readAudienceInTests = on;
}

/**
 * The age gate matched its pattern screen and did not finish. Records it and
 * tells staff, in the background. The session is NOT ended or held. Never
 * throws; never awaited by the turn.
 */
export function noteAgeConfirmFailed(input: {
  sessionId: string;
  channel: 'chat' | 'voice';
  reason: AgeConfirmFailureReason;
  /** How many times the confirmation was attempted. */
  attempts: number;
}): void {
  try {
    const { sessionId, channel, reason, attempts } = input;
    log.error(
      { sessionId, channel, reason, attempts },
      '[MinorSafeguard] the under-18 check did not finish; the session continues (fail-open by design)',
    );
    // Every failure is on the record; the notice is once per session.
    noteIntegrityEvent({ sessionId, kind: 'age_confirm_failed', reason, detail: { channel, attempts } });
    if (noticed.has(sessionId)) return;
    noticed.set(sessionId, Date.now());
    if (noticed.size > MAX_NOTICED) noticed.delete(noticed.keys().next().value as string);
    trackBackground(
      staffNoticeAllowed(sessionId)
        .then((allowed) => {
          if (allowed)
            emitHarnessStateNotice(sessionId, 'age_confirm_failed', HARNESS_STATE_STATUSES.age_confirm_failed.line);
        })
        .catch((err: unknown) => log.error({ err }, 'the staff notice about the age check could not be sent')),
    );
  } catch (err) {
    log.error({ err }, 'could not record that the age check did not finish');
  }
}
