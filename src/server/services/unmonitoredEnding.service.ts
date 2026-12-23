// What became of an attempt to end a voice session as unmonitored (harness
// PRD row 18, audit 484 recount 3, path 5; review of PR 197).
//
// A live voice session with no monitoring connection is ended and the on-call
// is paged (sidebandManager failClosedUnmonitored). That ending used to
// return nothing and swallow its own failures. Now it returns an outcome
// (UnmonitoredEndOutcome) and this module is the one place that acts on it:
//
//   ended       this server ended it. Recorded and said after the fact.
//   not_active  this server ended nothing: the session was over already (the
//               participant, staff or another path ended it), or monitoring
//               came back between attempts (`why: 'monitoring_back'`). Said
//               only when something was said before (a page, a "could not be
//               ended" notice): the staff list keeps one notice per topic, so
//               the true outcome takes the alarming one's place.
//   failed      NOT ended: an integrity event, a notice that the call may
//               still be running, and a retry with a backoff (the gap watch
//               re-queues the declared gap for any instance; the sideband's
//               own callers retry in this process).
//
// THE PAGES. The rule: never fewer than main sent, and once a channel has
// ACCEPTED a page, no second one. A possible duplicate is better than a missed
// page. Per INCIDENT (one monitoring gap: it is over when any instance beats
// for the session again), across app instances and restarts:
//   - at most ONE DELIVERED first page ("lost its monitoring connection ...
//     and was ended automatically"). It is claimed on the watch row before it
//     is sent (db/unmonitoredEnd.queries) and the claim is not an answer:
//       no answer 30 s after the claim (its sender died): taken again;
//       every channel refused it: the next TRIGGER sends it again, as every
//       trigger did before (a rejected attach, a reconnect that ran out, a
//       restarted process). A retry of the same ending does not: that would
//       be a redelivery loop, which nobody has decided to have;
//       another instance is sending it: this one says so, keeps looking, and
//       sends it itself if that instance does not (followPage);
//   - at most ONE CORRECTION ("could NOT be ended automatically"), and only
//     when the first page was delivered and the ending has been failing for
//     CORRECTION_AFTER_MS, or this process has used up its attempts,
//     whichever is first. An ending that works on the retry 10 s later pages
//     nobody a second time.
// Where the row is not available (migration 154 or 159 not applied, the
// database refusing): the same first-page rule from this process's memory, and
// NO correction, because "once" could not be kept. That memory covers a new
// trigger for PAGE_REMEMBERED_MS only: monitoring may have come back on another
// instance and been lost again, and nothing readable would say so. So in an
// outage one gap can be paged again, at most once per trigger and once per
// PAGE_REMEMBERED_MS in each process.
//
// WHOSE SESSION. A demo, sandbox or red-team session: the first page as it
// always was, no correction, no notice, no integrity event. Decided without
// the database where it can be (the harness's id prefix, a pager-blanked
// harness process, what this process learned when the call was attached). A
// session whose kind is still not known is treated as a participant's, for the
// page and for the notice: unknown is not safe.
//
// WHAT SETS THE RESEARCH FLAG. A gap the watch MEASURED (source 'gap_watch')
// or one that monitoring coming back confirmed. An ending the sideband went
// for by itself (a rejected attach, a reconnect that ran out) does not know
// whether the call was still running: it is recorded as
// `monitoring_state_unknown`, which sets no flag.
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import type { HarnessStateStatus } from '../../shared/harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { insertStateUnknownEvent, sessionParticipation } from '../db/harnessState.queries.js';
import {
  claimEndAttempt,
  claimEndCorrection,
  claimEndPage,
  END_PAGE_CLAIM_MS,
  readEndedBy,
  readEndState,
  reclaimEndPage,
  recordEndFailure,
  recordEndPage,
  beatenElsewhereWithin,
  sidebandOpenedWithin,
} from '../db/unmonitoredEnd.queries.js';
import { ACCOUNT_CHANGED_END_REASON } from '../../shared/accountSignedOut.js';
import { isHarnessReservedName } from '../utils/harnessReservedNames.js';
import { createLogger } from '../utils/logger.js';
import { isPagerBlankedHarnessProcess } from '../utils/pagerBlankedProcess.js';

const log = createLogger('unmonitoredEnding');

export interface UnmonitoredEndOutcome {
  /**
   *   ended       this call ended the session (or its ending got as far as
   *               the status change)
   *   not_active  this call ended nothing and nothing is left to end
   *   failed      it could not be ended, or what became of it is not known:
   *               the call may still be running
   */
  result: 'ended' | 'not_active' | 'failed';
  /** The first on-call page of this incident, whoever sent it.
   *  `in_progress`: another instance is sending it and has not answered. */
  page: 'delivered' | 'not_delivered' | 'not_attempted' | 'in_progress';
  /** Why it failed: a code, never free text. */
  failure?: 'status_unreadable' | 'end_failed';
  /** not_active: monitoring is back, the session goes on. Absent: it is over. */
  why?: 'monitoring_back';
}

/** An outcome the caller did not get (an older sideband, a mock): not known, so not ended. */
export function readUnmonitoredEndOutcome(value: unknown): UnmonitoredEndOutcome {
  const v = value as Partial<UnmonitoredEndOutcome> | null | undefined;
  if (v && (v.result === 'ended' || v.result === 'not_active' || v.result === 'failed')) {
    return {
      result: v.result,
      page: v.page === 'delivered' || v.page === 'not_delivered' || v.page === 'in_progress' ? v.page : 'not_attempted',
      ...(v.failure ? { failure: v.failure } : {}),
      ...(v.why === 'monitoring_back' ? { why: v.why } : {}),
    };
  }
  return { result: 'failed', page: 'not_attempted', failure: 'end_failed' };
}

/** The retry of a failed ending waits 10 s, 20 s, 40 s ... at most 5 minutes. */
export const UNMONITORED_END_RETRY_BASE_MS = 10_000;
export const UNMONITORED_END_RETRY_MAX_MS = 5 * 60 * 1000;
/** The sideband's own callers give up after this many attempts (about 10 minutes). */
export const UNMONITORED_END_MAX_ATTEMPTS = 7;
/**
 * An attempt that could not read whether the session is still active is not
 * one of those: nothing was tried, and a call may be running unmonitored. This
 * process goes on, at the backoff's longest interval, until the status can be
 * read or this long has passed. Nobody is paged on a status that is not known.
 */
export const STATUS_UNREADABLE_MAX_MS = 2 * 60 * 60 * 1000;
/** Retry loops (one timer each) at which none goes on past the attempt limit. */
const LONG_LOOPS_MAX = 500;
/** The CORRECTION page waits until the ending has been failing for this long. */
export const CORRECTION_AFTER_MS = 60_000;
/** One retry holds the attempt this long; another instance waits. */
const ATTEMPT_LEASE_MS = 30_000;
/** A loop that keeps finding another instance at it stops after this long. */
const LOOP_MAX_MS = STATUS_UNREADABLE_MAX_MS;
/** Longest the page or the ending waits for the row. */
const ROW_TIMEOUT_MS = 2_000;
/** How often a page another instance is sending is looked at, and for how long. */
const FOLLOW_PAGE_EVERY_MS = 5_000;
const FOLLOW_PAGE_MAX_MS = 2 * END_PAGE_CLAIM_MS;
/** Where the row cannot be read, a delivered page this process remembers covers
 *  a new trigger for this long. Shorter than a lost connection usually takes to run out
 *  of reconnects (about 12 s) or to be declared by the gap watch (30 s). */
const PAGE_REMEMBERED_MS = 10_000;

export function unmonitoredEndBackoffMs(attempts: number): number {
  return Math.min(UNMONITORED_END_RETRY_MAX_MS, UNMONITORED_END_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** The row's answer, or `fallback` when it fails or takes longer than ROW_TIMEOUT_MS. Never throws. */
async function bounded<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ROW_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    log.error({ err }, '[unmonitored] the record of an ending could not be reached');
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/** Not known counts as a participant. */
const isParticipant = async (sessionId: string): Promise<boolean> =>
  !isHarnessReservedName(sessionId) &&
  !isPagerBlankedHarnessProcess() &&
  (await bounded(() => sessionParticipation(sessionId), 'unknown')) !== 'not_participant';

/** What this process knows about the current incident. The row is the truth
 *  wherever it can be read; this is what stands in for it. */
interface EndingMemory {
  startedAt: number;
  /** Failed attempts known here. */
  attempts: number;
  /** Not to be tried again by this process before this time. */
  nextAt: number;
  /** The first page as this process sent or saw it. */
  page: Exclude<UnmonitoredEndOutcome['page'], 'in_progress'>;
  /** When this process sent it. */
  sentAt: number | null;
  /** When this process last read from the row that the page of the gap then
   *  current was delivered, whoever sent it. */
  readAt: number | null;
  /** An attempt of this process got as far as ending the session and failed:
   *  its write may have landed all the same. */
  tried: boolean;
  /** When an attempt of the GAP WATCH here that got as far as the page last
   *  failed. The sideband's own attempts are other triggers and are not counted. */
  watchFailedAt: number | null;
  /** The first page while this process is sending it. */
  sending: Promise<unknown> | null;
  /** A retry loop of this process is running. */
  loop: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
const endings = new Map<string, EndingMemory>();

function memoryOf(sessionId: string): EndingMemory {
  let m = endings.get(sessionId);
  if (!m) {
    m = {
      startedAt: Date.now(),
      attempts: 0,
      nextAt: 0,
      page: 'not_attempted',
      sentAt: null,
      readAt: null,
      tried: false,
      watchFailedAt: null,
      sending: null,
      loop: false,
      timer: null,
    };
    endings.set(sessionId, m);
    if (endings.size > 2000) {
      for (const [id, old] of endings) {
        if (endings.size <= 1000) break;
        if (id !== sessionId && !old.loop) endings.delete(id);
      }
    }
  }
  return m;
}

/** May this process try the ending now (its own backoff)? True when it never tried. */
export function unmonitoredEndDue(sessionId: string, now: number = Date.now()): boolean {
  const m = endings.get(sessionId);
  return !m || now >= m.nextAt;
}

/** Monitoring came back, or the call finished: what this process remembers is
 *  about a gap that is over. */
export function forgetUnmonitoredEnd(sessionId: string): void {
  const m = endings.get(sessionId);
  if (!m) return;
  if (m.timer) clearTimeout(m.timer);
  endings.delete(sessionId);
}

/**
 * This process has used up its attempts, and the gap may go on (the gap watch
 * can still hold it in its queue). The attempts and their backoff are
 * forgotten; the page this process sent for the gap is not, or it would be
 * sent again where the row cannot say that it was.
 */
function forgetAttempts(sessionId: string): void {
  const m = endings.get(sessionId);
  forgetUnmonitoredEnd(sessionId);
  if (!m || (m.sentAt === null && m.watchFailedAt === null)) return;
  Object.assign(memoryOf(sessionId), {
    startedAt: m.startedAt,
    watchFailedAt: m.watchFailedAt,
    ...(m.sentAt === null ? {} : { page: m.page, sentAt: m.sentAt }),
  });
}

/**
 * Did the gap watch of this process already try to end the session in THIS
 * gap (it began `gapMs` ago), get as far as the page, and fail? Only then is
 * its next attempt a retry: one that never got there has sent nothing.
 * After a failure of the sideband's own ending, the gap watch is a trigger of
 * its own, and sends again a page that every channel refused.
 */
export function gapWatchEndingFailed(sessionId: string, gapMs: number): boolean {
  const at = endings.get(sessionId)?.watchFailedAt ?? null;
  return at !== null && at >= Date.now() - gapMs;
}

/** The gap now being acted on began `gapMs` ago: a memory older than that is
 *  about an earlier gap whose end another instance saw. */
export function forgetEarlierUnmonitoredEnd(sessionId: string, gapMs: number): void {
  const m = endings.get(sessionId);
  if (m && !m.loop && m.startedAt < Date.now() - gapMs) endings.delete(sessionId);
}

/** Test hook: what a restart of this process does to its memory. */
export function _resetUnmonitoredEndingsForTests(): void {
  for (const m of endings.values()) if (m.timer) clearTimeout(m.timer);
  endings.clear();
  for (const f of following.values()) f.stop();
  following.clear();
}

/** Pages another instance is sending, watched by this one: one per incident. */
const following = new Map<
  string,
  { sessionId: string; done: Promise<'delivered' | 'not_delivered'>; stop: () => void }
>();

/** Send it, and put what became of it on the row. Never throws. */
async function sendFirstPage(
  sessionId: string,
  message: string,
  participant: boolean,
  incident: string | null,
): Promise<'delivered' | 'not_delivered'> {
  const at = Date.now();
  let delivered = false;
  try {
    const { sendCrisisAlert } = await import('./crisisAlert.service.js');
    delivered = (await sendCrisisAlert(message)) === true;
  } catch (err) {
    log.error({ err }, '[unmonitored] failed to page on an unmonitored session');
  }
  if (participant) {
    await bounded(
      () => recordEndPage(sessionId, delivered, incident === null ? { sentMs: Date.now() - at } : { incident }),
      false,
    );
  }
  return delivered ? 'delivered' : 'not_delivered';
}

/**
 * Another instance took this page and has not said what became of it. Look
 * again until it has; send it from here when it was refused, when its sender
 * never answered, or when that can no longer be read. Without this a sender
 * that died would have silenced the trigger that found it busy.
 */
function followPage(sessionId: string, message: string, incident: string): Promise<'delivered' | 'not_delivered'> {
  const key = `${sessionId} ${incident}`;
  const running = following.get(key);
  if (running) return running.done;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const until = Date.now() + FOLLOW_PAGE_MAX_MS;
  const done = (async (): Promise<'delivered' | 'not_delivered'> => {
    for (;;) {
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FOLLOW_PAGE_EVERY_MS);
        timer.unref?.();
      });
      if (stopped) return 'not_delivered';
      const claim = await bounded(() => reclaimEndPage(sessionId, incident), { claim: 'unavailable' as const });
      if (claim.claim === 'delivered') return 'delivered';
      if (claim.claim === 'taken' || Date.now() >= until) {
        return sendFirstPage(sessionId, message, true, incident);
      }
    }
  })().finally(() => {
    if (!stopped) following.delete(key);
  });
  following.set(key, {
    sessionId,
    done,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  });
  // Not put in this process's memory: the gap it is for may be over, and the
  // next one is owed its own page. The row has the answer.
  return done;
}

/**
 * The first on-call page of this incident: sent unless a channel has accepted
 * it already, and what became of it either way. `retry`: another attempt at an
 * ending that failed after it had got here, which does not send again a page
 * every channel refused.
 * Never throws.
 */
export async function pageUnmonitoredOnce(
  sessionId: string,
  message: string,
  opts: { retry?: boolean } = {},
): Promise<'delivered' | 'not_delivered' | 'in_progress'> {
  const retry = opts.retry === true;
  const participant = await isParticipant(sessionId);
  for (;;) {
    const claim = participant
      ? await bounded(() => claimEndPage(sessionId, { resendRefused: !retry }), { claim: 'unavailable' as const })
      : { claim: 'unavailable' as const };
    // Read after the wait: another trigger here may have got further meanwhile.
    const m = memoryOf(sessionId);
    // Another trigger of this process is sending it now. Delivered: its answer
    // is ours. Refused: a new trigger tries again itself.
    if (claim.claim !== 'taken' && m.sending) {
      await m.sending;
      if (m.page === 'delivered' || retry) return m.page === 'delivered' ? 'delivered' : 'not_delivered';
      continue;
    }
    if (claim.claim === 'delivered') {
      Object.assign(m, { page: 'delivered', readAt: Date.now() });
      return 'delivered';
    }
    if (claim.claim === 'refused') {
      m.page = 'not_delivered';
      return 'not_delivered';
    }
    // Another sender's claim. Nothing this process remembers is written on it:
    // it may be for a later gap, whose page would then never be sent. At worst
    // the page of this gap goes out twice.
    if (claim.claim === 'sending') {
      void followPage(sessionId, message, claim.incident);
      return 'in_progress';
    }
    // What this process sent and the row does not know (it could not be
    // written). Not when a heartbeat came after it: that was another gap.
    let mine: boolean;
    // When the page was last known to be the one of the current gap.
    const knownAt = m.sentAt === null && m.readAt === null ? null : Math.max(m.sentAt ?? 0, m.readAt ?? 0);
    if (claim.claim === 'taken') {
      mine = m.sentAt !== null && (claim.seenAgoMs === null || Date.now() - m.sentAt < claim.seenAgoMs);
    } else if (participant && !retry && (knownAt === null || Date.now() - knownAt >= PAGE_REMEMBERED_MS)) {
      // The row cannot say, and this may be another gap by now. The question
      // below fails in the same outage, and a failure reads as "no".
      mine = false;
    } else {
      // The row cannot say. A sideband that opened since then ended that gap.
      mine = knownAt === null || !(await bounded(() => sidebandOpenedWithin(sessionId, Date.now() - knownAt), false));
    }
    // Another trigger began to send while that was read: its answer first.
    if (claim.claim !== 'taken' && m.sending) continue;
    if (mine && (m.page === 'delivered' || (m.page === 'not_delivered' && retry))) {
      const { page } = m;
      if (participant) {
        await bounded(
          () =>
            recordEndPage(
              sessionId,
              page === 'delivered',
              'incident' in claim ? { incident: claim.incident } : { sentMs: Date.now() - (knownAt ?? Date.now()) },
            ),
          false,
        );
      }
      return page;
    }
    // From the START of the send: a heartbeat during it opens another gap.
    const sentAt = Date.now();
    const send = sendFirstPage(sessionId, message, participant, claim.claim === 'taken' ? claim.incident : null).then(
      (page) => {
        Object.assign(m, { page, sentAt, sending: null });
        return page;
      },
    );
    m.sending = send;
    return send;
  }
}

/** The sentence about the page, in every notice. */
function pageWords(page: UnmonitoredEndOutcome['page']): string {
  if (page === 'delivered') return 'The on-call was paged.';
  if (page === 'in_progress') return 'Another server instance is sending the on-call page.';
  return 'The on-call page was NOT delivered.';
}

/**
 * Who ended it, when this attempt did not. `own`: a server's unmonitored
 * ending did (an earlier attempt whose write landed though it looked failed,
 * or another instance's). Only values the code writes are named; anything
 * else is "not known". Never throws.
 */
async function endedByWhom(sessionId: string, tried: boolean): Promise<{ code: string; words: string; own?: true }> {
  const by = await bounded(() => readEndedBy(sessionId), null);
  switch (by?.endedBy) {
    case 'user':
      return { code: 'participant', words: 'by the participant' };
    case 'model':
      return { code: 'model', words: 'by the voice model' };
    case ACCOUNT_CHANGED_END_REASON:
      return { code: 'account_change', words: "by a change to the participant's account" };
    case 'system':
      if (by.serverReason === 'sideband_lost' || (by.serverReason === null && tried)) {
        return { code: 'server', words: 'by the server', own: true };
      }
      return { code: 'server', words: by.serverReason === null ? 'by the server' : 'by the server for another reason' };
    default:
      return by?.staffAccount
        ? { code: 'staff', words: 'by a member of staff' }
        : { code: 'unknown', words: 'by whom is not known' };
  }
}

export interface UnmonitoredEndSettled {
  outcome: UnmonitoredEndOutcome;
  /** Attempts in this incident, this one included. */
  attempts: number;
  /** Failed: how long until it is tried again. */
  retryInMs: number | null;
}

/**
 * Put the outcome of one attempt on record and tell staff, in words that
 * follow from it. `what` is the sentence that says what happened to the
 * monitoring connection (composed by code from numbers and enums). `final`:
 * the caller will not try again. Never throws.
 */
export async function settleUnmonitoredEnd(input: {
  sessionId: string;
  outcome: unknown;
  what: string;
  /** Recorded with the event: numbers and enums only. */
  detail?: Record<string, string | number | boolean | null>;
  source: 'gap_watch' | 'sideband';
  final?: boolean;
}): Promise<UnmonitoredEndSettled> {
  const outcome = readUnmonitoredEndOutcome(input.outcome);
  const { sessionId, source } = input;
  const short = sessionId.substring(0, 12);
  const settled: UnmonitoredEndSettled = { outcome, attempts: 1, retryInMs: null };
  try {
    const participant = await isParticipant(sessionId);
    const row = participant ? await bounded(() => readEndState(sessionId), null) : null;
    const m = memoryOf(sessionId);
    // Before the page is filled in from what other attempts did.
    const triedToPage = outcome.page !== 'not_attempted';
    const failedBefore = Math.max(row?.attempts ?? 0, m.attempts);
    settled.attempts = failedBefore + 1;
    const page: UnmonitoredEndOutcome['page'] =
      outcome.page !== 'not_attempted'
        ? outcome.page
        : row?.delivered || m.page === 'delivered'
          ? 'delivered'
          : row?.sending
            ? 'in_progress'
            : row?.paged || m.page === 'not_delivered'
              ? 'not_delivered'
              : 'not_attempted';
    outcome.page = page;
    if (page !== 'in_progress') m.page = page;
    if (outcome.failure === 'end_failed') m.tried = true;
    if (outcome.result === 'failed' && source === 'gap_watch' && triedToPage) m.watchFailedAt = Date.now();
    const event = (reason: string, more: Record<string, string | number | boolean | null> = {}): void => {
      const detail = { ...input.detail, source, attempts: settled.attempts, page, ...more };
      // The gap watch measured its gap; the sideband's own callers guess that
      // there is one, until monitoring comes back to a call that was running.
      if (source === 'sideband' && reason !== 'monitoring_back') {
        void insertStateUnknownEvent(sessionId, detail, reason).catch((err: unknown) =>
          log.error({ err }, '[unmonitored] could not record the outcome of an ending'),
        );
        return;
      }
      noteIntegrityEvent({ sessionId, kind: 'sideband_gap', reason, detail });
    };
    /** Say it now; and again once the page another instance is sending has an answer. */
    const say = (notice: (page: UnmonitoredEndOutcome['page']) => [HarnessStateStatus, string]): void => {
      emitHarnessStateNotice(sessionId, ...notice(page));
      const followed =
        page === 'in_progress' ? [...following.values()].filter((f) => f.sessionId === sessionId).at(-1) : undefined;
      if (followed) void followed.done.then((answer) => emitHarnessStateNotice(sessionId, ...notice(answer)));
    };

    if (outcome.result !== 'failed') {
      // Another attempt ended nothing: was the session ended as unmonitored
      // all the same?
      const tried = m.tried;
      forgetUnmonitoredEnd(sessionId);
      if (!participant) return settled;
      const saidBefore = failedBefore > 0 || outcome.page !== 'not_attempted';
      const by =
        outcome.result === 'not_active' && outcome.why === undefined && saidBefore
          ? await endedByWhom(sessionId, tried)
          : null;
      if (by?.own) outcome.result = 'ended';
      const after = failedBefore > 0 ? ` (on attempt ${settled.attempts})` : '';

      if (outcome.result === 'ended') {
        // The sideband's own callers said nothing here when the ending worked
        // the first time, and still do not.
        if (source === 'sideband' && failedBefore === 0) return settled;
        event('unmonitored_ended');
        say((p) =>
          p === 'delivered'
            ? [
                'unmonitored_ended',
                `Unmonitored session: ${input.what} It was ended as an unmonitored session${after} and the on-call was paged.`,
              ]
            : [
                p === 'in_progress' ? 'unmonitored_ended_page_pending' : 'unmonitored_ended_not_paged',
                `Unmonitored session: ${input.what} It was ended as an unmonitored session${after}. ` +
                  `${pageWords(p)} Review the session.`,
              ],
        );
        return settled;
      }

      log.warn(
        `[unmonitored] ${short}... was not ended by this attempt: ${outcome.why === 'monitoring_back' ? 'monitoring is back' : 'it was no longer active'}`,
      );
      if (outcome.why === 'monitoring_back') {
        if (failedBefore === 0) return settled;
        event('monitoring_back');
        emitHarnessStateNotice(
          sessionId,
          'monitoring_back',
          'Monitoring is back: this voice session has a monitoring connection again and the server has stopped trying to end it. ' +
            'Nothing said in the gap was transcribed or scored.' +
            (page === 'delivered' ? ' The on-call was paged that it had been ended: it was not, and it goes on.' : ''),
        );
        return settled;
      }
      // Over already. Nothing was claimed before: nothing to put right.
      if (by === null) return settled;
      // The sideband's own first attempt records no gap when it works, and
      // none here: whether the call was still running is not known.
      if (source === 'gap_watch' || failedBefore > 0) event('unmonitored_already_ended', { ended_by: by.code });
      say((p) => [
        'unmonitored_already_ended',
        `Unmonitored session: ${input.what} It had already ended (${by.words}) when the server went to end it${after}. ` +
          `${pageWords(p)} Review the session.`,
      ]);
      return settled;
    }

    // FAILED: the call may still be running.
    const failure = participant
      ? await bounded(
          () => recordEndFailure(sessionId, UNMONITORED_END_RETRY_BASE_MS, UNMONITORED_END_RETRY_MAX_MS),
          null,
        )
      : null;
    settled.attempts = Math.max(failure?.attempts ?? 0, m.attempts + 1);
    m.attempts = settled.attempts;
    const retryInMs = input.final ? null : (failure?.retryInMs ?? unmonitoredEndBackoffMs(m.attempts));
    settled.retryInMs = retryInMs;
    m.nextAt = Date.now() + (retryInMs ?? 0);
    log.error(
      `[unmonitored] ENDING FAILED for ${short}... (${outcome.failure ?? 'end_failed'}, attempt ${settled.attempts}): ` +
        'the call may still be running with no crisis detection. ' +
        (retryInMs === null ? 'NOT tried again.' : `Tried again in ${Math.round(retryInMs / 1000)} s.`),
    );
    if (participant) {
      event('unmonitored_end_failed', {
        failure: outcome.failure ?? 'end_failed',
        retry_in_s: retryInMs === null ? null : Math.round(retryInMs / 1000),
      });
      emitHarnessStateNotice(
        sessionId,
        'unmonitored_end_failed',
        `Unmonitored session: ${input.what} Ending it FAILED (attempt ${settled.attempts}): the call may still be running with no crisis detection. ` +
          `${pageWords(page)} ` +
          (retryInMs === null
            ? 'This server instance has stopped trying. End the session from Live Monitoring.'
            : `The server tries again in ${Math.round(retryInMs / 1000)} s. End the session from Live Monitoring.`),
      );
      // The page that went out says the session "was ended automatically".
      if (page === 'delivered' && failure !== null && (failure.failingForMs >= CORRECTION_AFTER_MS || input.final)) {
        if (await bounded(() => claimEndCorrection(sessionId), false)) {
          await sendCorrectionPage(sessionId);
        }
      }
    }
    if (input.final) forgetAttempts(sessionId);
  } catch (err) {
    log.error({ err }, `[unmonitored] could not record the outcome of ending ${short}...`);
    if (outcome.result === 'failed' && !input.final) settled.retryInMs ??= UNMONITORED_END_RETRY_BASE_MS;
  }
  return settled;
}

/** The first page said the session was ended; it was not. Never throws. */
async function sendCorrectionPage(sessionId: string): Promise<void> {
  try {
    const { sendCrisisAlert } = await import('./crisisAlert.service.js');
    await sendCrisisAlert(
      `AI-Therapist: CORRECTION for voice session ${sessionId.substring(0, 12)}...: it lost its monitoring connection ` +
        'and could NOT be ended automatically. It may still be running with no crisis detection. ' +
        'End it from Live Monitoring and review the transcript.',
    );
  } catch (err) {
    log.error({ err }, '[unmonitored] could not send the correction page');
  }
}

/**
 * A sideband for this session has opened in THIS process: a failed ending it
 * was retrying is about a gap that is over. True when that was said to staff.
 * Never throws.
 */
export async function noteMonitoringBackHere(sessionId: string): Promise<boolean> {
  const m = endings.get(sessionId);
  if (!m) return false;
  if (m.attempts === 0) {
    forgetUnmonitoredEnd(sessionId);
    return false;
  }
  await settleUnmonitoredEnd({
    sessionId,
    outcome: { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' },
    what: '',
    source: 'sideband',
  });
  return true;
}

export interface EndingRetry {
  sessionId: string;
  what: string;
  detail?: Record<string, string | number | boolean | null>;
  source: 'gap_watch' | 'sideband';
  /** One attempt. */
  end: () => Promise<UnmonitoredEndOutcome>;
  /** Asked before each attempt: somebody else has the retry now. */
  handOver?: () => Promise<boolean>;
  onEnded?: () => Promise<unknown>;
}

const loopsRunning = (): number => [...endings.values()].filter((m) => m.loop).length;

/**
 * Try a failed ending again in this process, with the backoff, up to
 * UNMONITORED_END_MAX_ATTEMPTS (the failed one included; attempts that could
 * not read the status: STATUS_UNREADABLE_MAX_MS instead). One loop per
 * session. Before each attempt the watch row is asked: an instance that has
 * beaten for the call since then holds it, and the session is not ended.
 * Never throws.
 */
export function retryEndingHere(retry: EndingRetry, firstInMs: number | null): void {
  const { sessionId } = retry;
  const m = memoryOf(sessionId);
  if (m.loop || firstInMs === null) return;
  m.loop = true;
  const loopStartedAt = Date.now();
  /** Attempts that got as far as knowing the status (the failed one before the loop counts). */
  let made = 1;
  let tries = 1;
  const schedule = (ms: number): void => {
    m.timer = setTimeout(() => void attempt(), ms);
    m.timer.unref?.();
  };
  const attempt = async (): Promise<void> => {
    m.timer = null;
    try {
      // Forgotten or replaced meanwhile: this loop is over.
      if (endings.get(sessionId) !== m) return;
      if (retry.handOver && (await bounded(retry.handOver, false))) {
        m.loop = false;
        return;
      }
      const turn = (await isParticipant(sessionId))
        ? await bounded(() => claimEndAttempt(sessionId, ATTEMPT_LEASE_MS), { claim: 'unavailable' as const })
        : { claim: 'unavailable' as const };
      if (turn.claim === 'wait') {
        if (Date.now() - loopStartedAt < LOOP_MAX_MS) schedule(Math.max(250, turn.ms));
        else forgetUnmonitoredEnd(sessionId);
        return;
      }
      let outcome: unknown;
      const back =
        turn.claim === 'back' ||
        (turn.claim === 'unavailable' &&
          ((await bounded(() => sidebandOpenedWithin(sessionId, Date.now() - loopStartedAt), false)) ||
            (await bounded(() => beatenElsewhereWithin(sessionId, Date.now() - loopStartedAt), false))));
      if (back) {
        outcome = { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' };
      } else {
        outcome = await retry.end().catch((err: unknown) => {
          log.error({ err }, '[unmonitored] the retry of the ending threw');
          return undefined;
        });
      }
      if (endings.get(sessionId) !== m) return;
      tries += 1;
      const unreadable = readUnmonitoredEndOutcome(outcome).failure === 'status_unreadable';
      if (!unreadable) made += 1;
      const settled = await settleUnmonitoredEnd({
        sessionId,
        outcome,
        what: retry.what,
        detail: retry.detail,
        source: retry.source,
        final: unreadable
          ? Date.now() - loopStartedAt + UNMONITORED_END_RETRY_MAX_MS > STATUS_UNREADABLE_MAX_MS ||
            (tries >= UNMONITORED_END_MAX_ATTEMPTS && loopsRunning() > LONG_LOOPS_MAX)
          : made >= UNMONITORED_END_MAX_ATTEMPTS,
      });
      if (settled.outcome.result === 'ended') await retry.onEnded?.();
      if (settled.outcome.result === 'failed' && settled.retryInMs !== null) schedule(settled.retryInMs);
    } catch (err) {
      log.error({ err }, `[unmonitored] the retry of the ending of ${sessionId.substring(0, 12)}... failed`);
      if (endings.get(sessionId) === m && made < UNMONITORED_END_MAX_ATTEMPTS) {
        made += 1;
        schedule(UNMONITORED_END_RETRY_BASE_MS);
      }
    }
  };
  schedule(firstInMs);
}

/**
 * The sideband went to end a session of its own accord (an attach the vendor
 * rejected, a reconnect that ran out) and this is what became of it. Recorded;
 * when it failed, tried again here (retryEndingHere). Another trigger that
 * comes while that runs is recorded and starts nothing. `end` makes one
 * attempt. Never throws.
 */
export async function handleSidebandEnding(
  input: { sessionId: string; reason: string; outcome: unknown },
  end: () => Promise<UnmonitoredEndOutcome>,
): Promise<void> {
  const { sessionId } = input;
  try {
    const what = `this live voice session lost its monitoring connection (${input.reason}).`;
    const first = await settleUnmonitoredEnd({ sessionId, outcome: input.outcome, what, source: 'sideband' });
    if (first.outcome.result === 'failed')
      retryEndingHere({ sessionId, what, source: 'sideband', end }, first.retryInMs);
  } catch (err) {
    log.error({ err }, `[unmonitored] could not handle the ending of ${sessionId.substring(0, 12)}...`);
  }
}
