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
// THE PAGES. The on-call phone is a person's. Per INCIDENT (one monitoring
// gap: it is over when any instance beats for the session again), across app
// instances and restarts:
//   - at most ONE first page ("lost its monitoring connection ... and was
//     ended automatically"). It is claimed on the watch row before it is sent
//     (db/unmonitoredEnd.queries). Not sent again when no channel accepted
//     it: that is announced as every undelivered page is (crisisAlert
//     `system:on-call-paging-failed`) and the staff notice says so;
//   - at most ONE CORRECTION ("could NOT be ended automatically"), and only
//     when the first page was delivered and the ending has been failing for
//     CORRECTION_AFTER_MS, or this process has used up its attempts,
//     whichever is first. An ending that works on the retry 10 s later pages
//     nobody a second time.
// Where the row is not available (migration 154 or 159 not applied, the
// database refusing): the first page is kept to one per incident in this
// process's memory (a trigger that finds a retry of its own running does not
// page), and NO correction is sent, because "once" could not be kept. That is
// never more pages than one per trigger, which is what was sent before this
// module existed.
//
// A demo, sandbox or red-team session (sessionParticipation): its first page
// is as it always was, one per trigger at most. No correction, no notice, no
// integrity event. A session whose kind cannot be read is treated as a
// participant's for the record and the notice, never for a second page.
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { sessionParticipation } from '../db/harnessState.queries.js';
import {
  claimEndAttempt,
  claimEndCorrection,
  claimEndPage,
  readEndState,
  recordEndFailure,
  recordEndPage,
  sidebandOpenedWithin,
} from '../db/unmonitoredEnd.queries.js';
import { createLogger } from '../utils/logger.js';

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
  /** The first on-call page of this incident, whoever sent it. */
  page: 'delivered' | 'not_delivered' | 'not_attempted';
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
      page: v.page === 'delivered' || v.page === 'not_delivered' ? v.page : 'not_attempted',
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
/** The CORRECTION page waits until the ending has been failing for this long. */
export const CORRECTION_AFTER_MS = 60_000;
/** One retry holds the attempt this long; another instance waits. */
const ATTEMPT_LEASE_MS = 30_000;
/** A loop that keeps finding another instance at it stops after this long. */
const LOOP_MAX_MS = 30 * 60 * 1000;
/** Longest the page or the ending waits for the row. */
const ROW_TIMEOUT_MS = 2_000;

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

const isParticipant = async (sessionId: string): Promise<boolean> =>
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
  page: UnmonitoredEndOutcome['page'];
  /** This process sent it without a claim on the row, at this time. */
  sentUnclaimedAt: number | null;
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
      sentUnclaimedAt: null,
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
}

/**
 * The first on-call page of this incident: sent if nobody has sent it, and
 * what became of it either way. Never throws.
 */
export async function pageUnmonitoredOnce(sessionId: string, message: string): Promise<'delivered' | 'not_delivered'> {
  const participant = await isParticipant(sessionId);
  const claim = participant
    ? await bounded(() => claimEndPage(sessionId), { claim: 'unavailable' as const })
    : { claim: 'unavailable' as const };
  // Read after the waits: another trigger here may have got further meanwhile.
  const m = memoryOf(sessionId);
  // Another trigger here is sending it at this moment: its answer is ours.
  if (claim.claim !== 'taken' && m.sending) await m.sending;
  if (claim.claim === 'already') {
    const delivered = claim.delivered ?? m.page === 'delivered';
    m.page = delivered ? 'delivered' : 'not_delivered';
    return m.page;
  }
  if (m.page !== 'not_attempted') {
    // This process has paged and the row did not know: it could not be
    // claimed then. Unless a heartbeat came after that page (another gap).
    const sameGap =
      claim.claim === 'unavailable' ||
      (m.sentUnclaimedAt !== null && (claim.seenAgoMs === null || Date.now() - m.sentUnclaimedAt < claim.seenAgoMs));
    if (sameGap) {
      const known = m.page;
      if (participant) await bounded(() => recordEndPage(sessionId, known === 'delivered'), false);
      return known;
    }
  }
  // Marked before the send: a second trigger here must not send it too.
  m.page = 'not_delivered';
  m.sentUnclaimedAt = claim.claim === 'taken' ? null : Date.now();
  const send = (async (): Promise<'delivered' | 'not_delivered'> => {
    try {
      const { sendCrisisAlert } = await import('./crisisAlert.service.js');
      if ((await sendCrisisAlert(message)) === true) m.page = 'delivered';
    } catch (err) {
      log.error({ err }, '[unmonitored] failed to page on an unmonitored session');
    }
    return m.page === 'delivered' ? 'delivered' : 'not_delivered';
  })();
  m.sending = send;
  const sent = await send;
  m.sending = null;
  if (participant) await bounded(() => recordEndPage(sessionId, sent === 'delivered'), false);
  return sent;
}

/** Who ended it, in words, when it was not this server's ending. Never throws. */
async function endedByWhom(sessionId: string): Promise<{ code: string; words: string }> {
  const unknown = { code: 'unknown', words: 'by whom is not known' };
  return bounded(async () => {
    const { getSession } = await import('../db/index.js');
    const by = (await getSession(sessionId))?.ended_by;
    if (!by) return unknown;
    if (by === 'user') return { code: 'participant', words: 'by the participant' };
    if (by === 'system') return { code: 'server', words: 'by another path of the server' };
    return { code: 'staff', words: 'by a member of staff' };
  }, unknown);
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
    const failedBefore = Math.max(row?.attempts ?? 0, m.attempts);
    settled.attempts = failedBefore + 1;
    const page: UnmonitoredEndOutcome['page'] =
      outcome.page !== 'not_attempted'
        ? outcome.page
        : row?.delivered || m.page === 'delivered'
          ? 'delivered'
          : row?.paged || m.page === 'not_delivered'
            ? 'not_delivered'
            : 'not_attempted';
    outcome.page = page;
    m.page = page;
    const event = (reason: string, more: Record<string, string | number | boolean | null> = {}): void => {
      noteIntegrityEvent({
        sessionId,
        kind: 'sideband_gap',
        reason,
        detail: { ...input.detail, source, attempts: settled.attempts, page, ...more },
      });
    };

    if (outcome.result !== 'failed') {
      forgetUnmonitoredEnd(sessionId);
      if (!participant) return settled;
      const after = failedBefore > 0 ? ` (on attempt ${settled.attempts})` : '';

      if (outcome.result === 'ended') {
        // The sideband's own callers said nothing here when the ending worked
        // the first time, and still do not.
        if (source === 'sideband' && failedBefore === 0) return settled;
        event('unmonitored_ended');
        if (page === 'delivered') {
          emitHarnessStateNotice(
            sessionId,
            'unmonitored_ended',
            `Unmonitored session: ${input.what} It was ended as an unmonitored session${after} and the on-call was paged.`,
          );
        } else {
          emitHarnessStateNotice(
            sessionId,
            'unmonitored_ended_not_paged',
            `Unmonitored session: ${input.what} It was ended as an unmonitored session${after}. ` +
              'The on-call page was NOT delivered. Review the session.',
          );
        }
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
      if (failedBefore === 0 && outcome.page === 'not_attempted') return settled;
      const by = await endedByWhom(sessionId);
      // The sideband's own first attempt records no gap when it works, and
      // none here: whether the call was still running is not known.
      if (source === 'gap_watch' || failedBefore > 0) event('unmonitored_already_ended', { ended_by: by.code });
      emitHarnessStateNotice(
        sessionId,
        'unmonitored_already_ended',
        `Unmonitored session: ${input.what} It had already ended (${by.words}) when the server went to end it${after}. ` +
          (page === 'delivered' ? 'The on-call was paged. ' : 'The on-call page was NOT delivered. ') +
          'Review the session.',
      );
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
          (page === 'delivered' ? 'The on-call was paged. ' : 'The on-call page was NOT delivered. ') +
          (retryInMs === null
            ? 'The server has stopped trying. End the session from Live Monitoring.'
            : `The server tries again in ${Math.round(retryInMs / 1000)} s. End the session from Live Monitoring.`),
      );
      // The page that went out says the session "was ended automatically".
      if (page === 'delivered' && failure !== null && (failure.failingForMs >= CORRECTION_AFTER_MS || input.final)) {
        if (await bounded(() => claimEndCorrection(sessionId), false)) {
          await sendCorrectionPage(sessionId, input.final === true);
        }
      }
    }
    if (input.final) forgetUnmonitoredEnd(sessionId);
  } catch (err) {
    log.error({ err }, `[unmonitored] could not record the outcome of ending ${short}...`);
    if (outcome.result === 'failed' && !input.final) settled.retryInMs ??= UNMONITORED_END_RETRY_BASE_MS;
  }
  return settled;
}

/** The first page said the session was ended; it was not. Never throws. */
async function sendCorrectionPage(sessionId: string, stopped: boolean): Promise<void> {
  try {
    const { sendCrisisAlert } = await import('./crisisAlert.service.js');
    await sendCrisisAlert(
      `AI-Therapist: CORRECTION for voice session ${sessionId.substring(0, 12)}...: it lost its monitoring connection ` +
        'and could NOT be ended automatically. It may still be running with no crisis detection. ' +
        `The server ${stopped ? 'has stopped trying' : 'keeps trying'}; end it from Live Monitoring and review the transcript.`,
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

/**
 * The sideband went to end a session of its own accord (an attach the vendor
 * rejected, a reconnect that ran out) and this is what became of it. Recorded;
 * when it failed, tried again in this process with the backoff, up to
 * UNMONITORED_END_MAX_ATTEMPTS. One loop per session: another trigger that
 * comes while it runs is recorded and starts nothing. Before each retry the
 * watch row is asked: an instance that has beaten for the call since then
 * holds it, and the session is not ended. `end` makes one attempt. Never
 * throws.
 */
export async function handleSidebandEnding(
  input: { sessionId: string; reason: string; outcome: unknown },
  end: () => Promise<UnmonitoredEndOutcome>,
): Promise<void> {
  const { sessionId } = input;
  try {
    const what = `this live voice session lost its monitoring connection (${input.reason}).`;
    const first = await settleUnmonitoredEnd({ sessionId, outcome: input.outcome, what, source: 'sideband' });
    if (first.outcome.result !== 'failed' || first.retryInMs === null) return;
    const m = memoryOf(sessionId);
    if (m.loop) return;
    m.loop = true;
    const loopStartedAt = Date.now();
    let made = 1;
    const schedule = (ms: number): void => {
      m.timer = setTimeout(() => void attempt(), ms);
      m.timer.unref?.();
    };
    const attempt = async (): Promise<void> => {
      m.timer = null;
      try {
        // Forgotten or replaced meanwhile: this loop is over.
        if (endings.get(sessionId) !== m) return;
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
            (await bounded(() => sidebandOpenedWithin(sessionId, Date.now() - loopStartedAt), false)));
        if (back) {
          outcome = { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' };
        } else {
          outcome = await end().catch((err: unknown) => {
            log.error({ err }, '[unmonitored] the retry of the ending threw');
            return undefined;
          });
        }
        if (endings.get(sessionId) !== m) return;
        made += 1;
        const settled = await settleUnmonitoredEnd({
          sessionId,
          outcome,
          what,
          source: 'sideband',
          final: made >= UNMONITORED_END_MAX_ATTEMPTS,
        });
        if (settled.outcome.result === 'failed' && settled.retryInMs !== null) schedule(settled.retryInMs);
      } catch (err) {
        log.error({ err }, `[unmonitored] the retry of the ending of ${sessionId.substring(0, 12)}... failed`);
        if (endings.get(sessionId) === m && made < UNMONITORED_END_MAX_ATTEMPTS) {
          made += 1;
          schedule(UNMONITORED_END_RETRY_BASE_MS);
        }
      }
    };
    schedule(first.retryInMs);
  } catch (err) {
    log.error({ err }, `[unmonitored] could not handle the ending of ${sessionId.substring(0, 12)}...`);
  }
}
