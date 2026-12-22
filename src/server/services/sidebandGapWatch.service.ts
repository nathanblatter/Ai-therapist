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
//      (the participant closed the tab or pressed End, the vendor closed or
//      cut it, the server ended it) is marked closed by the sideband manager
//      (noteSidebandCallOver, sideband_watch.closed_at) and is never judged,
//      however long its therapy session row stays active. What is judged is
//      a sideband that was LOST (an abnormal close with no session.closed)
//      or whose state nobody saw (the process holding it died): a call the
//      vendor may still consider live;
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
//     - a dashboard notice through the existing page-decision event (a
//       persistent notice on Live Monitoring, the one used for "not paged");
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
import os from 'node:os';
import { createLogger } from '../utils/logger.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { sidebandGapEnforcementOn } from './harnessStateSwitches.js';
import { noteSidebandGapSessions } from './vendorHealth.service.js';
import { sweepOwedSteers } from './owedSteers.service.js';
import {
  beatSidebandWatch,
  claimUnmonitored,
  markSidebandWatchClosed,
  getGapCandidates,
  getUnmonitoredNow,
  type GapCandidate,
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

const INSTANCE = `${os.hostname()}:${process.pid}`;

let timer: ReturnType<typeof setInterval> | null = null;
let startedAt = 0;
let running = false;

type Sideband = typeof import('./sidebandManager.service.js').sidebandManager;

function staffNotice(sessionId: string, kind: string, message: string, outcome = 'no_page'): void {
  try {
    if (!global.io) return;
    void broadcastAdminEventForSession(
      global.io,
      'session:page-decision',
      { sessionId, outcome, kind, level: null, riskScore: null, message, at: new Date() },
      sessionId,
    ).catch((err: unknown) => log.error({ err }, '[gap-watch] admin broadcast failed'));
  } catch (err) {
    log.error({ err }, '[gap-watch] admin broadcast failed');
  }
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
    const basis = candidate.risk_on_record ? 'risk_on_record' : 'steer_owed';
    // Answered from memory. A demo, sandbox or red-team session is never a
    // candidate (getGapCandidates leaves them out, the guard of
    // getOpenPageRetries), so none reaches the pager or a staff alert here.
    const enforce = sidebandGapEnforcementOn();
    const claimed = await claimUnmonitored({
      sessionId,
      afterSeconds: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      basis,
      enforced: enforce,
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
        enforced: enforce,
        declared_after_s: SIDEBAND_UNMONITORED_AFTER_MS / 1000,
      },
    });
    log.error(
      `[gap-watch] UNMONITORED: voice session ${short}... has had no monitoring connection for ${gapSeconds} s ` +
        `(${basis.replace(/_/g, ' ')}${candidate.steer_owed ? ', a safety steer is owed' : ''}). ` +
        (enforce ? 'Ending it as unmonitored.' : 'Recorded and staff alerted; enforcement is off.'),
    );
    const what =
      `the monitoring connection to this live voice session has been down for ${gapSeconds} s and the session has ` +
      `${candidate.risk_on_record ? 'medium or high risk on record' : 'a safety steer that could not be delivered'}` +
      `${candidate.risk_on_record && candidate.steer_owed ? ' and a safety steer that could not be delivered' : ''}. ` +
      'Nothing said in the gap is transcribed or scored, and the model cannot be steered.';
    if (!enforce) {
      staffNotice(sessionId, 'sideband_gap', `Not paged: ${what} The call is still running.`);
      return true;
    }
    staffNotice(
      sessionId,
      'sideband_gap',
      `Unmonitored session: ${what} It is being ended as an unmonitored session and the on-call is paged.`,
      'ended_unmonitored',
    );
    await sideband.endUnmonitoredSession(
      sessionId,
      `no monitoring connection for ${gapSeconds} s on a session with ${basis.replace(/_/g, ' ')}`,
    );
    return true;
  } catch (err) {
    log.error({ err }, `[gap-watch] could not handle the gap on ${short}...`);
    return false;
  }
}

/** One pass. Exported for tests; never throws. */
export async function runSidebandGapWatch(opts: { judge?: boolean } = {}): Promise<{
  beat: number;
  recovered: number;
  declared: number;
  delivered: number;
}> {
  const out = { beat: 0, recovered: 0, declared: 0, delivered: 0 };
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');

    // 1. Beat for what this instance holds open. GPT-Live sidebands only
    //    (getDelegationMode is null for another backend's session): a Grok
    //    voice call is proxied through this server, so when its socket is
    //    gone there is no call left to be unmonitored, and it is never judged.
    const mine = sidebandManager.getActiveConnections().filter((id) => sidebandManager.getDelegationMode(id) !== null);
    out.beat = mine.length;
    const recovered = await beatSidebandWatch(mine, INSTANCE);
    for (const r of recovered ?? []) {
      out.recovered += 1;
      log.warn(
        `[gap-watch] monitoring is back for ${r.session_id.substring(0, 12)}... after ${Math.round(r.gap_ms / 1000)} s`,
      );
      staffNotice(
        r.session_id,
        'sideband_gap',
        `Monitoring is back: this voice session has a monitoring connection again after ${Math.round(r.gap_ms / 1000)} s without one. ` +
          'Nothing said in the gap was transcribed or scored.',
        'recovered',
      );
    }

    // 2. Owed steers: close what can no longer be delivered, deliver what this
    //    instance can.
    const owed = await sweepOwedSteers();
    for (const sessionId of owed.sessionsOwed) {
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
      const candidates = await getGapCandidates(SIDEBAND_UNMONITORED_AFTER_MS / 1000);
      for (const candidate of candidates ?? []) {
        if (await declareUnmonitored(candidate, sidebandManager)) out.declared += 1;
      }
    }

    // 4. The health strip. An unreadable count changes nothing (the last
    //    reading stands), it is never read as "none".
    const now = await getUnmonitoredNow();
    if (now) noteSidebandGapSessions(now);
  } catch (err) {
    log.error({ err }, '[gap-watch] pass failed');
  }
  return out;
}

/**
 * This instance has just opened a sideband for the session: beat now, so a
 * declared gap is closed at once and not at the next tick. In the
 * background; never throws.
 */
export function noteSidebandAttached(sessionId: string): void {
  // Only a process that runs the watch beats. The red-team harness's child
  // server and a unit test do not start it, so they never write a heartbeat
  // another server on the same database would then judge.
  if (timer === null) return;
  void beatSidebandWatch([sessionId], INSTANCE, { attach: true })
    .then((recovered) => {
      for (const r of recovered ?? []) {
        log.warn(
          `[gap-watch] monitoring is back for ${r.session_id.substring(0, 12)}... after ${Math.round(r.gap_ms / 1000)} s`,
        );
      }
    })
    .catch((err: unknown) => log.error({ err }, '[gap-watch] beat on attach failed'));
}

/**
 * This instance saw the session's vendor call FINISH (the vendor closed it,
 * the socket closed normally, or the server ended the call): the watch row
 * is closed, so no instance judges it as a gap while the therapy session row
 * is still active (a participant who closed the tab), an open declaration on
 * it is resolved, and no steer is owed to it from now on. In the background;
 * never throws.
 */
export function noteSidebandCallOver(sessionId: string, reason: string): void {
  if (timer === null) return;
  void markSidebandWatchClosed(sessionId, reason).catch((err: unknown) =>
    log.error({ err }, '[gap-watch] could not mark the call as finished'),
  );
}

/** Start the watch: one pass every SIDEBAND_BEAT_MS. Idempotent; the timer
 *  never keeps the process alive. Called once by a booted server. */
export function startSidebandGapWatch(): void {
  if (timer) return;
  startedAt = Date.now();
  timer = setInterval(() => {
    if (running) return;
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
}
