// The sideband gap is a signal something reads (harness PRD row 18b,
// ai-therapist-494).
//
// While the server's monitoring connection ("sideband") to a live voice call
// is down, the participant and the voice model keep talking and the harness
// can do nothing: no turn is transcribed or scored, no steer can be injected,
// no tool runs. Until now a gap was written down once it was OVER
// (sidebandManager noteSidebandGap) and nothing read it; a gap that never
// ended (the process died and nothing re-attached, a reconnect that was never
// scheduled because the status read failed) was not seen at all.
//
// THE RULE
//
// Every app instance beats, every SIDEBAND_BEAT_MS, for the sessions whose
// sideband it holds OPEN (sideband_watch.seen_at, migration 154). A gap is
// therefore measured from the database and is the same for every instance,
// across a restart.
//
// A live voice session is UNMONITORED when all hold:
//   1. it is active and has had a heartbeat (a session whose sideband never
//      attached is failed closed where it always was, sidebandManager
//      failClosedUnmonitored). Only GPT-Live sidebands beat: a Grok voice
//      call runs through this server, so it cannot go on without it;
//   1b. the server has NOT seen its vendor call finish. A call that ended
//      (the vendor said session.closed, or the server ended it) is marked
//      closed by the sideband manager (noteSidebandCallOver,
//      sideband_watch.closed_at) and is never judged, however long its
//      therapy session row stays active. What is judged is a sideband that
//      was LOST (a socket close of ANY code with no session.closed, a normal
//      1000 included: the vendor's docs say a closing socket does not confirm
//      the session ended) or whose state nobody saw (the process holding it
//      died): a call the vendor may still consider live.
//      The instance that saw the call finish never declares it, whatever the
//      database says (sidebandManager.callFinished). Its write of the finish
//      is retried with a backoff (CLOSE_RETRY_*) until it lands; if another
//      instance declared the call in the meantime, the write that lands
//      resolves and CORRECTS that declaration (the event is re-labelled
//      `declared_after_call_finished`, the session's sideband_gap flag is no
//      longer set by it, staff are told);
//   1c. it is a participant's session: a demo, sandbox or red-team session
//      is never given a heartbeat and never judged;
//   2. no instance has held its sideband open for SIDEBAND_UNMONITORED_AFTER_MS
//      (30 seconds; longer than the manager's own reconnect attempts take);
//   3. it has medium or high risk on record (the flag, or a scored turn), or
//      a safety steer that is still owed (owedSteers.service).
//
// What happens then, once per gap, decided by the one instance that wins the
// claim (sideband_watch.unmonitored_at):
//
//   ALWAYS (staff-facing, no switch)
//     - an integrity event `sideband_gap` / `unmonitored` with the length of
//       the gap, which puts it on the session trace and sets the session's
//       sideband_gap flag;
//     - a dashboard notice on the harness-state event
//       (shared/harnessStateNotice.ts): its own dismissible list on Live
//       Monitoring, one notice per session and topic, never the paging
//       notice ('session:page-decision'), which it must not replace;
//     - the health strip's vendor component reads degraded with how many
//       sessions and the longest gap (vendorHealth noteSidebandGapSessions),
//       which raises the component's one staff alert.
//   No page is sent with the switch off. The vendor-termination page rule
//   (crisisPaging pageVendorTermination) was checked and does NOT apply: its
//   causes are the vendor's content filter and the vendor's session ceiling,
//   and its text tells the on-call the vendor ended the call, which is not
//   what happened here.
//
//   WITH system_config.sideband_gap_enforcement ON (default off)
//     - the session is ended the way an unmonitored session already is on
//       main (sidebandManager failClosedUnmonitored: the existing on-call
//       page for "lost its monitoring connection ... and was ended
//       automatically", the `sideband:unmonitored` staff event, and the
//       existing `sideband_lost` ending and participant message). Existing
//       rule, existing wording; the only new thing is that a sustained gap on
//       a risk session now reaches it. Demo, sandbox and red-team harness
//       sessions are recorded and never ended or paged from here.
//
// THE RESTART GRACE (enforcement only). With two app instances, the one that
// survives a restart of the other would end and page live calls that the
// replacement is about to re-attach (it does so 5 s after it boots,
// startup/backgroundJobs). So a declared gap is not ENFORCED while any app
// instance booted within the last RESTART_GRACE_S (90 s; app_instance_boots,
// written when an instance starts this watch), and never for longer than
// ENFORCEMENT_DEFER_MAX_MS of gap (120 s: an instance that keeps restarting
// does not hold enforcement off for ever). The declaration itself, its record
// and the staff notice are not delayed; the notice says the ending is
// waiting. A boot record that cannot be read counts as "an instance may have
// booted" up to the same limit.
//
// A GAP NOBODY DECLARED. When a sideband attaches to a call that no instance
// had beaten for longer than the declared time and that was not declared
// (every instance was down, or the one left had not judged it yet), the gap
// is recorded with its length before the heartbeat is overwritten
// (`sideband_gap` / `reattached_after_gap`, on the trace); staff get the
// dashboard notice only if the gap met the declare rule (rule 3) while it
// was open.
//
// The same tick delivers owed steers to the sessions this instance holds
// (a steer whose injection threw is retried without waiting for a reconnect)
// and closes the ones that can no longer be delivered.
//
// A heartbeat that stops is a gap even when the socket is in fact open
// (the instance cannot write to the database): the instance that still
// holds the socket never declares its own session, but another instance
// would. Both instances share the database the beat is written to, so this
// needs one instance to be cut off from it for 30 seconds while the other is
// not.
import { beginSweepTick, sweepStarted, sweepStopped } from '../utils/sweepLiveness.js';
import { INSTANCE } from '../utils/instanceId.js';
import { createLogger } from '../utils/logger.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import type { HarnessStateStatus } from '../../shared/harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { sidebandGapEnforcementOn } from './harnessStateSwitches.js';
import { noteSidebandGapSessions, noteSidebandGapUnreadable } from './vendorHealth.service.js';
import {
  forgetEarlierUnmonitoredEnd,
  forgetUnmonitoredEnd,
  gapWatchEndingFailed,
  readUnmonitoredEndOutcome,
  noteMonitoringBackHere,
  retryEndingHere,
  settleUnmonitoredEnd,
  unmonitoredEndDue,
  type UnmonitoredEndOutcome,
} from './unmonitoredEnding.service.js';
import { sweepOwedSteers } from './owedSteers.service.js';
import { readRecoveredEnding } from '../db/unmonitoredEnd.queries.js';
import { calmGapRecordHeld } from '../utils/startupReattach.js';
import {
  beatSidebandWatch,
  claimEnforcement,
  claimUnmonitored,
  closeSidebandWatch,
  GAP_MAX_AGE_SECONDS,
  getCalmGapCandidates,
  getEnforcementPending,
  getGapCandidates,
  getUnmonitoredNow,
  harnessStateKnownMissing,
  insertStateUnknownEvent,
  instanceBootedWithin,
  markCallStateUnknown,
  recordInstanceBoot,
  requeueEnforcement,
  sessionParticipation,
  settleEnforcement,
  takeAttachGaps,
  type GapCandidate,
  type RecoveredGap,
} from '../db/harnessState.queries.js';

const log = createLogger('sidebandGapWatch');

/** How often an instance beats for the sidebands it holds open. */
export const SIDEBAND_BEAT_MS = 10_000;

/**
 * The declared time: a risk session nobody has held a sideband to for this
 * long is unmonitored. The manager's own reconnect (three attempts, 2 s, 4 s
 * and 6 s apart) is over well inside it, and so is a blue-green cutover's
 * re-attach (5 s after boot).
 */
export const SIDEBAND_UNMONITORED_AFTER_MS = 30_000;

/** A process does not judge gaps until its own start-up re-attach has had
 *  time to run and beat. */
export const GAP_JUDGE_AFTER_START_MS = 30_000;

/**
 * The restart grace: with enforcement on, a declared gap is not enforced
 * while any app instance booted within this many seconds (it re-attaches to
 * live calls 5 s after boot; the attach itself retries for some seconds).
 */
export const RESTART_GRACE_S = 90;
/** The grace never holds enforcement off past this much gap. */
export const ENFORCEMENT_DEFER_MAX_MS = SIDEBAND_UNMONITORED_AFTER_MS + RESTART_GRACE_S * 1000;

/** The write that a call finished is retried after 1 s, 2 s, 4 s ... at most every 30 s. */
export const CLOSE_RETRY_BASE_MS = 1_000;
export const CLOSE_RETRY_MAX_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let startedAt = 0;
let running = false;
let bootRecorded = false;

/** Calls this instance saw finish whose record is not written yet. */
interface PendingClose {
  reason: string;
  finishedAt: number;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
}
const pendingCloses = new Map<string, PendingClose>();
/** Calls whose finish this instance has put on record (bounded). */
const closesWritten = new Set<string>();

type Sideband = typeof import('./sidebandManager.service.js').sidebandManager;

/** The dashboards' harness-state notice (never the paging notice). Never throws. */
function staffNotice(sessionId: string, status: HarnessStateStatus, message: string): void {
  emitHarnessStateNotice(sessionId, status, message);
}

/** Did this instance see the session's vendor call finish? False when unknown. Never throws. */
function callFinishedHere(sideband: Sideband, sessionId: string): boolean {
  try {
    return (sideband as { callFinished?: (id: string) => boolean }).callFinished?.(sessionId) === true;
  } catch {
    return false;
  }
}

/**
 * Does the restart grace hold enforcement off for a gap of this length? True
 * while an app instance booted within RESTART_GRACE_S (or the boots cannot be
 * read), and never past ENFORCEMENT_DEFER_MAX_MS of gap. Never throws.
 */
async function restartGraceHolds(gapMs: number): Promise<boolean> {
  if (gapMs >= ENFORCEMENT_DEFER_MAX_MS) return false;
  try {
    return (await instanceBootedWithin(RESTART_GRACE_S)) !== false;
  } catch {
    return true;
  }
}

/**
 * End one declared gap's session as unmonitored and put what BECAME of it on
 * record (audit 484 recount 3, path 5): the row says `enforced` and staff
 * read "it was ended, the on-call was paged" only once that has happened. An
 * ending that failed is recorded as failed, staff are told the call may
 * still be running, and the gap goes back in the queue for any instance to
 * try again once its backoff is over (kept on the row for every instance,
 * db/unmonitoredEnd.queries). The caller holds the claim
 * (claimUnmonitored or claimEnforcement). Returns true when the session was
 * ended by this call. Never throws.
 */
async function endDeclaredGap(
  sideband: Sideband,
  input: {
    sessionId: string;
    reason: string;
    what: string;
    gapMs: number;
    basis: string | null;
    /** The gap watch's own ending of this gap got as far as the page and failed (a re-queued gap). */
    retry: boolean;
  },
): Promise<boolean> {
  const { sessionId } = input;
  let outcome: unknown;
  // What this process remembers of an EARLIER gap (another instance saw it
  // end) says nothing about this one: neither its page nor its backoff.
  forgetEarlierUnmonitoredEnd(sessionId, input.gapMs);
  // Only an attempt after one that got as far as the page is a retry.
  let pageTried = input.retry;
  const end = async (): Promise<UnmonitoredEndOutcome> => {
    const made = await sideband.endUnmonitoredSession(sessionId, input.reason, { retry: pageTried });
    pageTried ||= readUnmonitoredEndOutcome(made).page !== 'not_attempted';
    return made;
  };
  try {
    outcome = await end();
  } catch (err) {
    // Written never to throw; an outcome that is not known is not "ended".
    log.error({ err }, `[gap-watch] ending ${sessionId.substring(0, 12)}... as unmonitored threw`);
    outcome = undefined;
  }
  const said = {
    sessionId,
    what: input.what,
    detail: { gap_ms: Math.round(input.gapMs), ...(input.basis ? { basis: input.basis } : {}) },
    source: 'gap_watch' as const,
  };
  const settled = await settleUnmonitoredEnd({ ...said, outcome });
  const result = settled.outcome.result;
  if (result === 'ended') {
    await settleEnforcement(sessionId, true);
    return true;
  }
  // `not_active`: the session ended by another path first; nothing is queued.
  if (result === 'not_active') return false;
  // Staff were just told it is tried again. When the queue could not be
  // written (the database that refused the ending refuses this too) no
  // instance would: this process keeps the retry until it can be, or until
  // the ending works, within the attempt limit.
  if ((await requeueEnforcement(sessionId)) === 'failed') {
    retryEndingHere(
      {
        ...said,
        end: async () =>
          sideband.isConnected(sessionId)
            ? { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' }
            : end(),
        handOver: async () => !sidebandGapEnforcementOn() || (await requeueEnforcement(sessionId)) !== 'failed',
        onEnded: () => settleEnforcement(sessionId, true),
      },
      settled.retryInMs,
    );
  }
  return false;
}

/** Longest the page waits to learn whether a restart was the cause. */
const RESTART_CAUSE_TIMEOUT_MS = 2_000;

/** Did a server instance start within this gap? Not known (also: no answer in
 *  time, the page is waiting for it): false. Never throws. */
async function restartedWithin(gapMs: number): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      instanceBootedWithin(Math.ceil(gapMs / 1000)).then((booted) => booted === true),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), RESTART_CAUSE_TIMEOUT_MS);
        timeout.unref?.();
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Declared gaps whose ending was waiting for the restart grace: end the ones
 * whose grace is over and whose monitoring is still not back. Only with the
 * switch on. Returns how many this call ended. Never throws.
 */
async function enforceWaitingGaps(sideband: Sideband): Promise<number> {
  let ended = 0;
  try {
    if (!sidebandGapEnforcementOn()) return 0;
    for (const pending of (await getEnforcementPending()) ?? []) {
      const sessionId = pending.session_id;
      if (sideband.isConnected(sessionId) || callFinishedHere(sideband, sessionId)) continue;
      if (await restartGraceHolds(pending.gap_ms)) continue;
      // A failed ending is tried again with a backoff: the row's, for every
      // instance (getEnforcementPending leaves it out), and this process's
      // own where the row cannot say.
      forgetEarlierUnmonitoredEnd(sessionId, pending.gap_ms);
      if (!unmonitoredEndDue(sessionId)) continue;
      if (!(await claimEnforcement(sessionId))) continue;
      const gapSeconds = Math.round(pending.gap_ms / 1000);
      log.error(
        `[gap-watch] UNMONITORED: voice session ${sessionId.substring(0, 12)}... still has no monitoring connection ` +
          `after ${gapSeconds} s. Ending it as unmonitored.`,
      );
      const settled = await endDeclaredGap(sideband, {
        sessionId,
        // The ending record reads "after a server restart" as the reason
        // (shared/sessionEnding SIDEBAND_CAUSE_RESTART_MARKER). A gap may also
        // be waiting because an earlier ending failed: say it only when a
        // server instance did start within the gap.
        reason: (await restartedWithin(pending.gap_ms))
          ? `no monitoring connection for ${gapSeconds} s (not back after a server restart)`
          : `no monitoring connection for ${gapSeconds} s (monitoring did not come back)`,
        what:
          `the monitoring connection to this live voice session has been down for ${gapSeconds} s and did not come back. ` +
          'Nothing said in the gap is transcribed or scored, and the model cannot be steered.',
        gapMs: pending.gap_ms,
        basis: null,
        retry: gapWatchEndingFailed(sessionId, pending.gap_ms),
      });
      if (settled) ended += 1;
    }
  } catch (err) {
    log.error({ err }, '[gap-watch] could not enforce the waiting gaps');
  }
  return ended;
}

/**
 * One candidate: declare it (if this instance wins the claim and the gap
 * still stands), record it, tell staff, and with the switch on end the
 * session as unmonitored. Returns true when this call declared it. Never
 * throws.
 */
export async function declareUnmonitored(candidate: GapCandidate, sideband: Sideband): Promise<boolean> {
  const sessionId = candidate.session_id;
  const short = sessionId.substring(0, 12);
  try {
    // This instance holds it open: its beat is late, the session is not unmonitored.
    if (sideband.isConnected(sessionId)) return false;
    // This instance SAW the call finish and its record of that has not
    // landed (the database refused the write): a finished call is not a gap,
    // whatever the row says. Make sure the write is still being retried.
    if (callFinishedHere(sideband, sessionId)) {
      noteSidebandCallOver(sessionId, 'socket_closed');
      return false;
    }
    const basis = candidate.risk_on_record ? 'risk_on_record' : 'steer_owed';
    // Answered from memory. A demo, sandbox or red-team session is never a
    // candidate (getGapCandidates leaves them out, the guard of
    // getOpenPageRetries), so none reaches the pager or a staff alert here.
    const enforcementOn = sidebandGapEnforcementOn();
    // The restart grace: only the ENDING waits, and only with the switch on.
    const waiting = enforcementOn && (await restartGraceHolds(candidate.gap_ms));
    const enforce = enforcementOn && !waiting;
    // The row never says `enforced` here: that is written once the ending
    // has happened (endDeclaredGap). This call holds the ending of a gap it
    // declares with `enforce`; one that waits is queued.
    const claimed = await claimUnmonitored({
      sessionId,
      afterSeconds: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      basis,
      enforced: false,
      enforcePending: waiting,
    });
    if (!claimed) return false;

    const gapSeconds = Math.round(claimed.gapMs / 1000);
    noteIntegrityEvent({
      sessionId,
      kind: 'sideband_gap',
      reason: 'unmonitored',
      detail: {
        gap_ms: Math.round(claimed.gapMs),
        basis,
        steer_owed: candidate.steer_owed,
        // Never true at the declaration: the ending has not run yet. What
        // became of it is its own event (`unmonitored_ended` or
        // `unmonitored_end_failed`).
        enforced: false,
        declared_after_s: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
        ...(waiting ? { enforcement: 'waiting_restart_grace', restart_grace_s: RESTART_GRACE_S } : {}),
        ...(enforce ? { enforcement: 'attempting' } : {}),
      },
    });
    log.error(
      `[gap-watch] UNMONITORED: voice session ${short}... has had no monitoring connection for ${gapSeconds} s ` +
        `(${basis.replace(/_/g, ' ')}${candidate.steer_owed ? ', a safety steer is owed' : ''}). ` +
        (enforce
          ? 'Ending it as unmonitored.'
          : waiting
            ? `Recorded and staff alerted; an app instance booted within the last ${RESTART_GRACE_S} s, so the ending waits for it to re-attach.`
            : 'Recorded and staff alerted; enforcement is off.'),
    );
    const what =
      `the monitoring connection to this live voice session has been down for ${gapSeconds} s and the session has ` +
      `${candidate.risk_on_record ? 'medium or high risk on record' : 'a safety steer that could not be delivered'}` +
      `${candidate.risk_on_record && candidate.steer_owed ? ' and a safety steer that could not be delivered' : ''}. ` +
      'Nothing said in the gap is transcribed or scored, and the model cannot be steered.';
    if (waiting) {
      staffNotice(
        sessionId,
        'unmonitored_waiting',
        `Not paged yet: ${what} A server instance started within the last ${RESTART_GRACE_S} s and may be re-attaching to this call. ` +
          'If monitoring is not back when that time is up, the session is ended as unmonitored and the on-call is paged.',
      );
      return true;
    }
    if (!enforce) {
      staffNotice(sessionId, 'unmonitored', `Not paged: ${what} The call is still running.`);
      return true;
    }
    // The notice is worded from what became of the ending, after it.
    await endDeclaredGap(sideband, {
      sessionId,
      reason: `no monitoring connection for ${gapSeconds} s on a session with ${basis.replace(/_/g, ' ')}`,
      what,
      gapMs: claimed.gapMs,
      basis,
      retry: false,
    });
    return true;
  } catch (err) {
    log.error({ err }, `[gap-watch] could not handle the gap on ${short}...`);
    return false;
  }
}

/**
 * A gap on a session with NO risk on record and no owed steer (audit 484
 * recount 3, row 18 residual 3). It used never to be declared, so nothing
 * said that the session ran unmonitored. It is put on the record: the watch
 * row (which a typed hand-off reads) and an integrity event
 * `sideband_gap` / `unmonitored_no_risk`, which is on the session trace and
 * sets the session's sideband_gap flag. A gap whose monitoring socket closed
 * normally with no word from the vendor that the call ended is NOT called a
 * gap: basis `state_unknown` and the event kind `monitoring_state_unknown`,
 * which sets no flag, until an attach proves the call was still running
 * (noteRecovered). NO staff alert, no health-strip
 * reading, no page, and the session is never ended on it, with the switch on
 * or off: the ending rule keeps its risk condition. Should risk come onto
 * the record while the gap is still open, the ordinary declaration takes the
 * row over (claimUnmonitored). Returns true when this call recorded it.
 * Never throws.
 */
export async function recordCalmGap(candidate: GapCandidate, sideband: Sideband): Promise<boolean> {
  const sessionId = candidate.session_id;
  try {
    if (sideband.isConnected(sessionId)) return false;
    if (callFinishedHere(sideband, sessionId)) {
      noteSidebandCallOver(sessionId, 'socket_closed');
      return false;
    }
    const stateUnknown = candidate.state_unknown === true || statesUnknown.has(sessionId);
    const claimed = await claimUnmonitored({
      sessionId,
      afterSeconds: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      basis: stateUnknown ? 'state_unknown' : 'no_risk',
      enforced: false,
      enforcePending: false,
    });
    if (!claimed) return false;
    if (stateUnknown) {
      await insertStateUnknownEvent(sessionId, {
        gap_ms: Math.round(claimed.gapMs),
        basis: 'state_unknown',
        enforced: false,
        declared_after_s: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      });
      log.warn(
        `[gap-watch] the monitoring socket of ${sessionId.substring(0, 12)}... closed normally ` +
          `${Math.round(claimed.gapMs / 1000)} s ago and whether the call went on is not known. Recorded as that.`,
      );
      return true;
    }
    noteIntegrityEvent({
      sessionId,
      kind: 'sideband_gap',
      reason: 'unmonitored_no_risk',
      detail: {
        gap_ms: Math.round(claimed.gapMs),
        basis: 'no_risk',
        enforced: false,
        declared_after_s: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      },
    });
    log.warn(
      `[gap-watch] voice session ${sessionId.substring(0, 12)}... has had no monitoring connection for ` +
        `${Math.round(claimed.gapMs / 1000)} s (no risk on record, no steer owed). Recorded; staff are not alerted.`,
    );
    return true;
  } catch (err) {
    log.error({ err }, `[gap-watch] could not record the gap on ${sessionId.substring(0, 12)}...`);
    return false;
  }
}

/** Passes in a row with the gap store unreadable before the health strip's
 *  vendor reading ages to `unknown` (30 s: the declared time). */
export const GAP_STORE_UNREADABLE_PASSES = 3;
let unreadablePasses = 0;

/**
 * One pass read the gap store, or could not (audit 484 recount 3, row 18
 * residual 5). The pass that could not is counted; a reading that has not
 * been refreshed for GAP_STORE_UNREADABLE_PASSES passes is no longer shown
 * as if it were current: the vendor component reads `unknown`
 * (`sideband_gap:unreadable`). "Migration 154 is not applied" is reported at
 * once as `sideband_gap:migration_154_missing`: no gap is judged and no steer
 * is stored on such a database, which is not "no gaps, no debt". One staff
 * alert per incident (vendorHealth). Returns true while the reading is
 * unknown. Never throws.
 */
function noteGapStoreRead(ok: boolean): boolean {
  try {
    if (ok) {
      unreadablePasses = 0;
      return false;
    }
    unreadablePasses += 1;
    if (harnessStateKnownMissing()) {
      noteSidebandGapUnreadable('migration_154_missing');
      return true;
    }
    if (unreadablePasses >= GAP_STORE_UNREADABLE_PASSES) {
      noteSidebandGapUnreadable('unreadable');
      return true;
    }
  } catch (err) {
    log.error({ err }, '[gap-watch] could not record that the gap store is unreadable');
  }
  return false;
}

/** Sessions whose steer this process holds in memory. Never throws. */
async function heldSteerSessions(): Promise<string[]> {
  try {
    const m = (await import('./crisisIntervention.service.js')) as { sessionsWithHeldSteer?: () => string[] };
    return m.sessionsWithHeldSteer?.() ?? [];
  } catch {
    return [];
  }
}

/** Calls whose socket closed here with no word that they ended, and whose
 *  mark on the watch row is not written yet (retried every pass). */
const statesUnknown = new Set<string>();

async function flushStatesUnknown(): Promise<void> {
  for (const sessionId of [...statesUnknown]) {
    if (await markCallStateUnknown(sessionId)) statesUnknown.delete(sessionId);
  }
}

/**
 * The monitoring socket of this call closed normally (1000) and the vendor
 * never said session.closed: whether the call is still running is not known
 * (sidebandManager handleClose). The gap watch goes on judging it; what it
 * records for a session with no risk says "not known", not "a gap". In the
 * background; never throws.
 */
export function noteSidebandStateUnknown(sessionId: string): void {
  if (timer === null) return;
  statesUnknown.add(sessionId);
  void flushStatesUnknown().catch((err: unknown) =>
    log.error({ err }, '[gap-watch] could not mark a call state as unknown'),
  );
}

/** A beat ended a declared or recorded gap: put on record and said what follows from its basis. Never throws. */
async function noteRecovered(r: RecoveredGap, opts: { told?: boolean } = {}): Promise<void> {
  const seconds = Math.round(r.gap_ms / 1000);
  log.warn(`[gap-watch] monitoring is back for ${r.session_id.substring(0, 12)}... after ${seconds} s`);
  // The call was still running all along: now it is known to have been a gap.
  if (r.basis === 'state_unknown') {
    noteIntegrityEvent({
      sessionId: r.session_id,
      kind: 'sideband_gap',
      reason: 'reattached_after_gap',
      detail: { gap_ms: Math.round(r.gap_ms), declared: false, met_declare_rule: false, state_was_unknown: true },
    });
    return;
  }
  // A gap that was recorded only (no risk on record): staff were not alerted
  // to it and are not sent its "back" notice either.
  if (r.basis === 'no_risk' || opts.told) return;
  // Ending it had been tried and had failed (any instance): it goes on.
  const ending = await readRecoveredEnding(r.session_id, r.gap_ms);
  if (ending && ending.attempts > 0) {
    noteIntegrityEvent({
      sessionId: r.session_id,
      kind: 'sideband_gap',
      reason: 'monitoring_back',
      detail: {
        gap_ms: Math.round(r.gap_ms),
        attempts: ending.attempts,
        page: ending.delivered ? 'delivered' : ending.paged ? 'not_delivered' : 'not_attempted',
        source: 'gap_watch',
      },
    });
  }
  staffNotice(
    r.session_id,
    'monitoring_back',
    `Monitoring is back: this voice session has a monitoring connection again after ${seconds} s without one. ` +
      'Nothing said in the gap was transcribed or scored.' +
      (ending && ending.attempts > 0
        ? ' The server has stopped trying to end it.' +
          (ending.delivered ? ' The on-call was paged that it had been ended: it was not, and it goes on.' : '')
        : ''),
  );
}

let beating = false;

/** Beat for the calls this instance holds. `recovered` is null when it could
 *  not be written. Never throws. */
async function beatForMine(sideband: Sideband): Promise<{ sessions: number; recovered: number | null }> {
  beating = true;
  try {
    await (sideband as Partial<Sideband>).leaveCallsHeldElsewhere?.();
    const mine = sideband.getActiveConnections().filter((id) => sideband.getDelegationMode(id) !== null);
    const recovered = await beatSidebandWatch(mine, INSTANCE);
    for (const r of recovered ?? []) {
      forgetUnmonitoredEnd(r.session_id);
      await noteRecovered(r);
    }
    return { sessions: mine.length, recovered: recovered === null ? null : recovered.length };
  } finally {
    beating = false;
  }
}

/** One pass. Exported for tests; never throws. */
export async function runSidebandGapWatch(opts: { judge?: boolean } = {}): Promise<{
  beat: number;
  recovered: number;
  declared: number;
  delivered: number;
  enforced: number;
  /** Gaps on sessions with no risk on record, recorded only. */
  recorded: number;
}> {
  const out = { beat: 0, recovered: 0, declared: 0, delivered: 0, enforced: 0, recorded: 0 };
  // Did every read of the gap store this pass needed come back?
  let storeRead = true;
  // Liveness (utils/sweepLiveness.ts): a pass that threw, could not write its
  // beat or could not read the unmonitored count is a failed pass. A watch
  // that keeps failing must not leave the strip reading "no gaps".
  const tick = beginSweepTick('sideband_gap_watch');
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');

    // 0. This instance's boot, for the restart grace of every instance:
    //    written by the first pass that can (a running watch only).
    if (timer !== null && !bootRecorded) bootRecorded = await recordInstanceBoot(INSTANCE);

    // 1. Beat for what this instance holds open. GPT-Live sidebands only
    //    (getDelegationMode is null for another backend's session): a Grok
    //    voice call is proxied through this server, so when its socket is
    //    gone there is no call left to be unmonitored, and it is never judged.
    const beat = await beatForMine(sidebandManager);
    out.beat = beat.sessions;
    if (beat.recovered === null) tick.fail();
    else out.recovered = beat.recovered;

    // 2. Owed steers: close what can no longer be delivered, deliver what this
    //    instance can.
    //    A steer this process holds in memory only (its stored row could not
    //    be written) is delivered the same way: the store does not list it.
    const owed = await sweepOwedSteers();
    for (const sessionId of new Set([...owed.sessionsOwed, ...(await heldSteerSessions())])) {
      if (!sidebandManager.isConnected(sessionId)) continue;
      try {
        const { deliverPendingSteer } = await import('./crisisIntervention.service.js');
        if (await deliverPendingSteer(sessionId, 'sweep')) out.delivered += 1;
      } catch (err) {
        log.error({ err }, `[gap-watch] could not deliver the owed steer of ${sessionId.substring(0, 12)}...`);
      }
    }

    // 3. Gaps.
    const judge = opts.judge ?? Date.now() - startedAt >= GAP_JUDGE_AFTER_START_MS;
    if (judge) {
      // First: an on-call page may be waiting on it, and what follows can be
      // many slow writes.
      out.enforced = await enforceWaitingGaps(sidebandManager);
      const candidates = await getGapCandidates(SIDEBAND_UNMONITORED_AFTER_MS / 1000);
      if (candidates === null) storeRead = false;
      for (const candidate of candidates ?? []) {
        if (await declareUnmonitored(candidate, sidebandManager)) out.declared += 1;
      }
      // Gaps on sessions with no risk on record: recorded, never alerted on.
      // Not before the start-up re-attach has run (utils/startupReattach).
      await flushStatesUnknown();
      const calm = calmGapRecordHeld() ? [] : await getCalmGapCandidates(SIDEBAND_UNMONITORED_AFTER_MS / 1000);
      if (calm === null) storeRead = false;
      for (const candidate of calm ?? []) {
        if (await recordCalmGap(candidate, sidebandManager)) out.recorded += 1;
      }
    }

    // 4. The health strip. An unreadable store is never read as "none", and
    //    the last reading does not stand for ever either: after
    //    GAP_STORE_UNREADABLE_PASSES passes in a row the component reads
    //    `unknown` (noteGapStoreRead). Migration 154 not applied is said at
    //    once and once: nothing is being judged at all.
    const now = await getUnmonitoredNow();
    if (now === null) storeRead = false;
    if (!storeRead) tick.fail();
    //    While it reads unknown, a count that could still be read does not
    //    put a number back: the judging behind it did not run.
    const unknown = noteGapStoreRead(storeRead);
    if (now && !unknown) noteSidebandGapSessions(now);
  } catch (err) {
    tick.fail();
    log.error({ err }, '[gap-watch] pass failed');
  } finally {
    tick.end();
  }
  return out;
}

/**
 * This instance has just opened a sideband for the session: beat now, so a
 * declared gap is closed at once and not at the next tick, and a gap nobody
 * declared is recorded with its length before the beat overwrites it. In the
 * background; never throws.
 */
export function noteSidebandAttached(sessionId: string): void {
  // A call that is attached is live: a finish this instance noted for an
  // earlier leg is not written over it.
  cancelPendingClose(sessionId);
  closesWritten.delete(sessionId);
  statesUnknown.delete(sessionId);
  // Whose session it is, asked while the database answers: an ending that
  // fails because it does not must still know a demo from a participant.
  void warmParticipation(sessionId);
  // A failed ending this process is retrying is about a gap that is over.
  const told = noteMonitoringBackHere(sessionId).catch(() => false);
  // Only a process that runs the watch beats. The red-team harness's child
  // server and a unit test do not start it, so they never write a heartbeat
  // another server on the same database would then judge.
  if (timer === null) return;
  void (async () => {
    const gaps = await takeAttachGaps([sessionId], INSTANCE, SIDEBAND_UNMONITORED_AFTER_MS / 1000);
    for (const gap of gaps ?? []) recordAttachGap(gap);
    const recovered = await beatSidebandWatch([sessionId], INSTANCE, { attach: true });
    for (const r of recovered ?? []) {
      await noteRecovered(r, { told: await told });
    }
  })().catch((err: unknown) => log.error({ err }, '[gap-watch] beat on attach failed'));
}

async function warmParticipation(sessionId: string): Promise<void> {
  try {
    await sessionParticipation(sessionId);
  } catch {
    // Asked again when it matters.
  }
}

/** A sideband attached after a gap nobody had declared: on the record, with its length. Never throws. */
function recordAttachGap(gap: {
  session_id: string;
  gap_ms: number;
  risk_on_record: boolean;
  steer_owed: boolean;
}): void {
  try {
    const seconds = Math.round(gap.gap_ms / 1000);
    const metRule = gap.risk_on_record || gap.steer_owed;
    noteIntegrityEvent({
      sessionId: gap.session_id,
      kind: 'sideband_gap',
      reason: 'reattached_after_gap',
      detail: {
        gap_ms: Math.round(gap.gap_ms),
        declared: false,
        met_declare_rule: metRule,
        risk_on_record: gap.risk_on_record,
        steer_owed: gap.steer_owed,
      },
    });
    log.error(
      `[gap-watch] a monitoring connection is back for ${gap.session_id.substring(0, 12)}... after ${seconds} s ` +
        'in which no instance held one and no gap was declared. Recorded.',
    );
    if (!metRule) return;
    staffNotice(
      gap.session_id,
      'gap_found',
      `Monitoring is back: this voice session had no monitoring connection for ${seconds} s and the gap was not declared while it was open ` +
        `(no server instance was judging it). The session has ${gap.risk_on_record ? 'medium or high risk on record' : 'a safety steer that could not be delivered'}. ` +
        'Nothing said in the gap was transcribed or scored.',
    );
  } catch (err) {
    log.error({ err }, '[gap-watch] could not record the gap before an attach');
  }
}

function cancelPendingClose(sessionId: string): void {
  const pending = pendingCloses.get(sessionId);
  if (!pending) return;
  if (pending.timer) clearTimeout(pending.timer);
  pendingCloses.delete(sessionId);
}

/** A false declaration was corrected by a finish that landed late: tell staff. Never throws. */
function noteCorrectedDeclaration(
  sessionId: string,
  c: { gapMs: number | null; enforced: boolean; recordedOnly?: boolean },
): void {
  try {
    // A recorded-only gap (no risk on record) was never reported to staff:
    // its record is corrected, and there is nothing to retract on a dashboard.
    if (c.recordedOnly === true) return;
    log.error(
      `[gap-watch] CORRECTION: voice session ${sessionId.substring(0, 12)}... was declared unmonitored, but its call had ` +
        'already finished (the record of that could not be written at the time). The declaration is corrected on the record' +
        (c.enforced ? '; the session had been ended as unmonitored on it.' : '.'),
    );
    staffNotice(
      sessionId,
      'corrected',
      'Correction: this voice session was reported as unmonitored, but its call had already finished when that was declared ' +
        '(the server that saw it finish could not record it at the time). There was no monitoring gap' +
        (c.enforced
          ? '; the session was ended as unmonitored and the on-call was paged on that report.'
          : '; nothing else was done on that report.'),
    );
  } catch (err) {
    log.error({ err }, '[gap-watch] could not tell staff about the corrected declaration');
  }
}

async function attemptClose(sessionId: string): Promise<void> {
  const pending = pendingCloses.get(sessionId);
  if (!pending) return;
  pending.timer = null;
  pending.attempt += 1;
  const finishedMsAgo = Date.now() - pending.finishedAt;
  let outcome: 'written' | 'not_applicable' | 'missing' | 'failed' = 'failed';
  try {
    const result = await closeSidebandWatch(sessionId, pending.reason, {
      finishedMsAgo,
      // A write that lands late may find a declaration made in between.
      correct: pending.attempt > 1 || finishedMsAgo > CLOSE_RETRY_BASE_MS,
    });
    outcome = result.outcome;
    for (const c of result.corrected) noteCorrectedDeclaration(sessionId, c);
  } catch (err) {
    log.error({ err }, '[gap-watch] could not mark the call as finished');
  }
  // The attach of a new leg cancelled this while the write was in flight.
  if (pendingCloses.get(sessionId) !== pending) return;
  if (outcome === 'written' || outcome === 'not_applicable') {
    pendingCloses.delete(sessionId);
    closesWritten.add(sessionId);
    if (closesWritten.size > 2000) {
      for (const id of closesWritten) {
        if (closesWritten.size <= 1000) break;
        closesWritten.delete(id);
      }
    }
    if (pending.attempt > 1) {
      log.warn(
        `[gap-watch] the finish of the call of ${sessionId.substring(0, 12)}... is on record after ${pending.attempt} attempts ` +
          `(${Math.round(finishedMsAgo / 1000)} s late)`,
      );
    }
    return;
  }
  // Not written. Retried until it lands; given up only when the row could no
  // longer be judged anyway (GAP_MAX_AGE_SECONDS) or the watch has stopped.
  if (timer === null || finishedMsAgo > GAP_MAX_AGE_SECONDS * 1000) {
    pendingCloses.delete(sessionId);
    return;
  }
  const delay = Math.min(CLOSE_RETRY_MAX_MS, CLOSE_RETRY_BASE_MS * 2 ** (pending.attempt - 1));
  pending.timer = setTimeout(() => void attemptClose(sessionId), delay);
  pending.timer.unref?.();
}

/**
 * This instance saw the session's vendor call FINISH (the vendor said
 * session.closed, or the server ended the call): the watch row is closed, so
 * no instance judges it as a gap while the therapy session row is still
 * active (a participant who closed the tab), an open declaration on it is
 * resolved, and no steer is owed to it from now on.
 *
 * The write is retried with a backoff until it lands (attemptClose). A
 * second call for the same finish (handleClose after session.closed, the
 * disconnect after that) starts nothing new while a write is pending or
 * done. In the background; never throws.
 */
export function noteSidebandCallOver(sessionId: string, reason: string): void {
  if (timer === null) return;
  if (pendingCloses.has(sessionId) || closesWritten.has(sessionId)) return;
  pendingCloses.set(sessionId, { reason, finishedAt: Date.now(), attempt: 0, timer: null });
  void attemptClose(sessionId);
}

/** Test hooks. */
export function _pendingCloseCountForTests(): number {
  return pendingCloses.size;
}
export function _resetSidebandGapWatchForTests(): void {
  for (const p of pendingCloses.values()) if (p.timer) clearTimeout(p.timer);
  pendingCloses.clear();
  closesWritten.clear();
  bootRecorded = false;
  unreadablePasses = 0;
  statesUnknown.clear();
}

/** Start the watch: one pass every SIDEBAND_BEAT_MS. Idempotent; the timer
 *  never keeps the process alive. Called once by a booted server. */
export function startSidebandGapWatch(): void {
  if (timer) return;
  startedAt = Date.now();
  bootRecorded = false;
  // The watch runs the owed-steer sweep inside its pass.
  sweepStarted('sideband_gap_watch', SIDEBAND_BEAT_MS);
  sweepStarted('owed_steer_sweep', SIDEBAND_BEAT_MS);
  timer = setInterval(() => {
    if (running) {
      // A pass that takes long must not stop the beat: another instance would
      // take the calls held here for calls nobody monitors.
      if (!beating) {
        void import('./sidebandManager.service.js')
          .then((m) => beatForMine(m.sidebandManager))
          .catch((err: unknown) => log.error({ err }, '[gap-watch] beat failed'));
      }
      return;
    }
    running = true;
    void runSidebandGapWatch().finally(() => {
      running = false;
    });
  }, SIDEBAND_BEAT_MS);
  timer.unref?.();
}

export function stopSidebandGapWatch(): void {
  if (timer) clearInterval(timer);
  timer = null;
  sweepStopped('sideband_gap_watch');
  sweepStopped('owed_steer_sweep');
  for (const p of pendingCloses.values()) if (p.timer) clearTimeout(p.timer);
  pendingCloses.clear();
}
