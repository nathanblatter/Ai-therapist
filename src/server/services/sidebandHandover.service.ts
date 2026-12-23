// A container that is told to stop (SIGTERM, the last step of a deploy) hands
// its live voice calls to an instance that goes on running.
//
// The start-up re-attach looks once. A call that began here after the new
// container had looked is known to nobody else, so it is offered: this
// instance writes the offer on the watch row and goes on monitoring until
// another one has beaten for the call, then lets go. Only the holder can offer
// a call, so an instance that is merely slow, paused or cut off from the
// database never loses one, and nobody has to guess whether it is alive.
//
// With or without a call, pages to the on-call that are on their way, turns that
// are being scored and what follows from them are finished first.
//
// `docker stop` kills the process 10 s after the signal. Whatever nobody has
// taken by LISTEN_MS is let go of, still on offer, so that its last words are
// stored and scored in the time that is left.
import { createLogger } from '../utils/logger.js';
import { INSTANCE } from '../utils/instanceId.js';
import { beatSidebandWatch, harnessStateKnownMissing } from '../db/harnessState.queries.js';
import { isHandoverMark, readSidebandHolders, releaseSidebands } from '../db/sidebandHandover.queries.js';
import { settleBackground, trackTurn } from '../utils/backgroundWork.js';
import { within } from './sidebandCloseStatus.js';

const log = createLogger('sideband-handover');

/** From the signal: how long this instance goes on monitoring calls nobody has taken. */
export const LISTEN_MS = 5_000;
/** From the signal: a page that has no answer by then is written down as owed. */
export const OWE_MS = 8_000;
/** From the signal: the process ends by then. A second before docker's 10 s are
 *  over, because a busy process learns of the signal late. */
export const EXIT_MS = 8_800;
const POLL_MS = 250;
const SETTLE_MS = 500;
/** Another instance's beat this recent means it monitors the call (it beats every 10 s). */
const BEATEN_MS = 15_000;

const signal = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

let handingOver = false;
/** Voice starts under way here: from just before the vendor is asked until the route has answered. */
const starts = new Set<Promise<void>>();
/** Calls whose watch row was seen to say that they are offered, or taken by another instance. */
const onOffer = new Set<string>();
/** Resolves when this instance has stopped offering calls: one that is new after that reaches nobody. */
let offersEnd = signal();
let offersEnded = false;
const endOffers = () => {
  offersEnded = true;
  offersEnd.resolve();
};

/** This process is about to end: no voice call may start here. */
export const isHandingOver = (): boolean => handingOver;

/**
 * Called immediately before the vendor is asked for a call. Null: this process
 * is stopping, and the call must not be made. Otherwise the process goes on
 * offering calls, within its limits, until the returned function is called.
 */
export function beginVoiceStart(): (() => void) | null {
  if (handingOver) return null;
  const { promise, resolve } = signal();
  starts.add(promise);
  trackTurn(promise);
  return () => {
    starts.delete(promise);
    resolve();
  };
}

/**
 * Attach to a call that was just created. Resolves when it is monitored here
 * and this process goes on running, or when another instance can take it.
 * Throws when the attach fails, and when this process is stopping and can no
 * longer hand the call over: the caller then ends the call.
 */
export async function attachOrRefuse(sessionId: string, attach: () => Promise<void>): Promise<void> {
  if (!offersEnded) await Promise.race([attach(), offersEnd.promise]);
  while (handingOver && !offersEnded && !onOffer.has(sessionId)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (handingOver && !onOffer.has(sessionId)) {
    throw new Error('this instance is stopping and nobody else can take the new call');
  }
}

/** Exported for tests. Resolves when the process may end; never throws. */
export async function handOverSidebands(): Promise<void> {
  if (handingOver) return;
  handingOver = true;
  const from = Date.now();
  const left = (until: number) => Math.max(0, from + until - Date.now());
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    // Its beats would write over the offers.
    (await import('./sidebandGapWatch.service.js')).stopSidebandGapWatch();
    let letGoOf = 0;
    const letGo = (id: string) => {
      sidebandManager.letGo(id);
      letGoOf += 1;
    };
    /** Offered and still not on the watch: nobody else will take it (demo, sandbox, red-team). */
    const offered = new Set<string>();
    while (left(LISTEN_MS) > 0 && !harnessStateKnownMissing()) {
      const calls = sidebandManager.callsToHandOver();
      if (calls.held.length === 0 && calls.lost.length === 0 && !calls.opening && starts.size === 0) break;
      try {
        const rows = await within(readSidebandHolders(calls.held), left(LISTEN_MS));
        const taken = rows.filter(
          (r) => r.seen_by !== null && r.seen_by !== INSTANCE.slice(0, 80) && !isHandoverMark(r.seen_by),
        );
        for (const r of rows) if (r.seen_by !== null && r.seen_by !== INSTANCE.slice(0, 80)) onOffer.add(r.session_id);
        for (const r of taken) if (r.age_ms < BEATEN_MS) letGo(r.session_id);
        const known = new Set(rows.map((r) => r.session_id));
        const waiting = calls.held.filter((id) => known.has(id) || !offered.has(id));
        // One that has only just begun has no row before its first beat.
        const first = calls.held.filter((id) => !known.has(id) && !offered.has(id));
        if (first.length > 0) await within(beatSidebandWatch(first, INSTANCE), left(LISTEN_MS));
        await within(releaseSidebands(calls, INSTANCE, BEATEN_MS), left(LISTEN_MS));
        for (const id of calls.held) offered.add(id);
        if (waiting.length === 0 && !calls.opening && starts.size === 0) break;
      } catch (err) {
        log.warn({ err }, 'could not offer the voice calls of this instance; it is tried again');
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, left(LISTEN_MS))));
    }
    endOffers();
    const rest = sidebandManager.callsToHandOver().held;
    if (rest.length > 0) log.warn({ calls: rest.length }, 'nobody has taken these voice calls yet; they stay on offer');
    for (const id of rest) letGo(id);
    // The assistant's own words are stored without anything to wait on.
    const stored = letGoOf > 0 ? new Promise((resolve) => setTimeout(resolve, SETTLE_MS)) : null;
    const settled = Promise.allSettled([sidebandManager.turnsSettled(), stored]).then(() =>
      settleBackground(from + EXIT_MS),
    );
    let done = false;
    void settled.then(() => (done = true));
    await within(settled, left(OWE_MS)).catch(() => undefined);
    if (done) return;
    await within(
      import('./crisisPaging.service.js').then((m) => m.owePagesInFlight()),
      left(EXIT_MS),
    );
    await within(settled, left(EXIT_MS)).catch(() => undefined);
  } catch (err) {
    log.error({ err }, 'handing over the voice calls failed');
    endOffers();
  }
}

/** On SIGTERM: hand over, then end the process. With nothing under way it ends at once. */
export function installSidebandHandover(): void {
  let stopping = false;
  // `on`, not `once`: a second signal must not end a process that is finishing.
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), EXIT_MS);
    void handOverSidebands().finally(() => process.exit(0));
  });
}

/** For tests. */
export const _resetSidebandHandoverForTests = (): void => {
  handingOver = false;
  offersEnded = false;
  offersEnd = signal();
  starts.clear();
  onOffer.clear();
};
