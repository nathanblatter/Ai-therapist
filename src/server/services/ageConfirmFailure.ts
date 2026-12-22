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
// integrity event on the session (migration 160), and a staff notice on the
// harness-state event (shared/harnessStateNotice.ts), so a person can read
// the transcript. Three different things can have gone wrong, and each has
// its own fixed line that claims only what is known:
//
//   confirm_error                    no verdict was obtained. The check did
//                                    not end the session.
//   handling_error                   the confirmation answered, not a minor
//                                    with enough confidence, and what
//                                    followed failed.
//   minor_confirmed_handling_failed  the confirmation found a minor and
//                                    ending the session for it failed
//                                    part-way. The most serious of the three.
//
// The session's status is READ at that moment and said in the notice (ended,
// not ended, or could not be read), never assumed: the participant may have
// hung up, or an earlier fragment may already have had the session ended. Nor
// does a notice say that nobody was paged, only that it does not page: the
// crisis pipeline may have paged for the same words.
//
// One notice per session, except that a more serious one is still sent after
// a less serious one (and never the other way: on the dashboards the later
// notice takes the earlier one's place). "Already told" is read from the
// integrity events on the session, so a restart or the other container does
// not repeat it; this process's own memory answers first. Where that read
// fails, or migration 160 is not applied, only the memory is left and a
// repeat is possible: staff are told twice rather than not at all.
//
// Once this process has obtained a CONFIRMED under-18 verdict in the session
// (utils/confirmedMinors.ts) a lesser failure is recorded and not told.
//
// Nothing is held, nothing is ended, nothing is said to the participant or
// the model, and nobody is paged.
//
// A demo account's session and a red-team harness session get the record and
// no notice (the rule every harness-facing alert follows).
import { createLogger } from '../utils/logger.js';
import { minorConfirmedHere } from '../utils/confirmedMinors.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { knownDemoAccountSession } from '../utils/sessionAccounts.js';
import {
  AGE_SESSION_STATUS_SENTENCES,
  HARNESS_STATE_STATUSES,
  type AgeSessionStatus,
} from '../../shared/harnessStateNotice.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';

const log = createLogger('ageConfirmFailure');

/** Longest each background read here may take (whose session it is, what
 *  staff were told before, whether the session is ended). Past it the notice
 *  is sent: a real session is never silenced by a slow read. */
export const AGE_NOTICE_AUDIENCE_TIMEOUT_MS = 1_500;

const KIND = 'age_confirm_failed';

export type AgeConfirmFailureReason = 'confirm_error' | 'handling_error' | 'minor_confirmed_handling_failed';

const NOTICE = {
  confirm_error: { status: 'age_confirm_failed', rank: 1 },
  handling_error: { status: 'age_check_handling_failed', rank: 1 },
  minor_confirmed_handling_failed: { status: 'age_minor_handling_failed', rank: 2 },
} as const satisfies Record<AgeConfirmFailureReason, object>;

const rankOf = (reason: unknown): number =>
  typeof reason === 'string' && Object.prototype.hasOwnProperty.call(NOTICE, reason)
    ? NOTICE[reason as AgeConfirmFailureReason].rank
    : 0;

/** The most serious failure this process has taken up, per session, and the
 *  work on its latest one. */
const noticed = new Map<string, { rank: number; work: Promise<void> }>();
const MAX_NOTICED = 2000;

/** Test hook. */
export function _resetAgeConfirmFailureForTests(): void {
  noticed.clear();
}

let readAudienceInTests = false;
/** Test hook: let the background reads through to the (mocked) queries. */
export function _readAgeNoticeAudienceInTests(on: boolean): void {
  readAudienceInTests = on;
}
// Inside a unit test the pool is usually not mocked: no read.
const readsOff = (): boolean => !!process.env.VITEST && !readAudienceInTests;

async function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out`)), AGE_NOTICE_AUDIENCE_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** May staff be told? Not for a demo or harness session. Unknown: yes, except
 *  for a session id that carries the harness prefix. */
async function staffNoticeAllowed(sessionId: string): Promise<boolean> {
  if (knownDemoAccountSession(sessionId) === true) return false;
  if (readsOff()) return !sessionId.startsWith('redteam_');
  try {
    const { isHarnessOrDemoSession } = await import('../db/crisisCardDelivery.queries.js');
    const harnessOrDemo = await bounded(isHarnessOrDemoSession(sessionId), 'audience read');
    if (harnessOrDemo === null) return !sessionId.startsWith('redteam_');
    return !harnessOrDemo;
  } catch (err) {
    log.warn({ err }, 'could not read whose session this is; telling staff');
    return !sessionId.startsWith('redteam_');
  }
}

/** The most serious age-check failure already on the session's record, by
 *  any process. 0: none, or it could not be read (then staff are told). */
async function rankOnRecord(sessionId: string): Promise<number> {
  if (readsOff()) return 0;
  try {
    const { getSessionIntegrityEvents } = await import('../db/sessionIntegrity.queries.js');
    const events = await bounded(getSessionIntegrityEvents(sessionId), 'earlier age-check failures read');
    return Math.max(0, ...(events ?? []).filter((e) => e.kind === KIND).map((e) => rankOf(e.reason)));
  } catch (err) {
    log.warn({ err }, 'could not read whether staff were already told about this age check; telling them');
    return 0;
  }
}

/** Is the session ended, as the database says right now? */
async function readSessionStatus(sessionId: string): Promise<AgeSessionStatus> {
  if (readsOff()) return 'unknown';
  try {
    const { getEndingEvidence } = await import('../db/sessionEndings.queries.js');
    const row = await bounded(getEndingEvidence(sessionId), 'session status read');
    if (row?.status === 'active') return 'not_ended';
    return row?.status === 'ended' || row?.status === 'archived' ? 'ended' : 'unknown';
  } catch (err) {
    log.warn({ err }, 'could not read whether the session was ended; the notice says so');
    return 'unknown';
  }
}

/**
 * The age gate matched its pattern screen and did not finish. Records it and
 * tells staff, in the background. The session is NOT ended or held by this.
 * Never throws; never awaited by the turn.
 */
export function noteAgeConfirmFailed(input: {
  sessionId: string;
  channel: 'chat' | 'voice';
  reason: AgeConfirmFailureReason;
  /** How many times the confirmation was attempted, where the caller knows. */
  attempts?: number;
}): void {
  try {
    const { sessionId, channel, reason, attempts } = input;
    const notice = NOTICE[reason];
    log.error({ sessionId, channel, reason, attempts }, '[MinorSafeguard] the under-18 check did not finish');
    const before = noticed.get(sessionId);
    const mayTell = (before?.rank ?? 0) < notice.rank;
    const work = (async () => {
      // One failure of a session at a time: a second one written while the
      // first is still reading the record would be taken for an earlier one
      // and nobody would be told of either.
      await before?.work;
      // The earlier record is read BEFORE this failure is written, or this
      // one would be found and taken for an earlier one. Each read is
      // bounded and answers something whatever happens, so the event is
      // always written.
      const [onRecord, sessionStatus] = await Promise.all([
        mayTell ? rankOnRecord(sessionId) : 0,
        readSessionStatus(sessionId),
      ]);
      // Every failure is on the record; the notice is once per session.
      noteIntegrityEvent({
        sessionId,
        kind: KIND,
        reason,
        detail: {
          channel,
          ...(attempts === undefined ? {} : { attempts }),
          session_status: sessionStatus,
        },
      });
      if (!mayTell || onRecord >= notice.rank) return;
      if (!(await staffNoticeAllowed(sessionId))) return;
      // A minor was confirmed in this session (an earlier fragment, or while
      // this was being read): "could not be completed" is no longer the news.
      if (notice.rank < NOTICE.minor_confirmed_handling_failed.rank && minorConfirmedHere(sessionId)) return;
      const line = HARNESS_STATE_STATUSES[notice.status].line;
      emitHarnessStateNotice(sessionId, notice.status, `${line} ${AGE_SESSION_STATUS_SENTENCES[sessionStatus]}`);
    })().catch((err: unknown) => log.error({ err }, 'the failed age check could not be recorded or told to staff'));
    noticed.delete(sessionId);
    noticed.set(sessionId, { rank: Math.max(before?.rank ?? 0, notice.rank), work });
    if (noticed.size > MAX_NOTICED) noticed.delete(noticed.keys().next().value as string);
    trackBackground(work);
  } catch (err) {
    log.error({ err }, 'could not record that the age check did not finish');
  }
}
