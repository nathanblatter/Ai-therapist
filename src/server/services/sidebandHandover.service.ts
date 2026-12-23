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
// `docker stop` kills the process 10 s after the signal. Whatever nobody has
// taken by LISTEN_MS is let go of, still on offer, so that its last words are
// stored and scored in the time that is left.
import { createLogger } from '../utils/logger.js';
import { INSTANCE } from '../utils/instanceId.js';
import { beatSidebandWatch, harnessStateKnownMissing } from '../db/harnessState.queries.js';
import { isHandoverMark, readSidebandHolders, releaseSidebands } from '../db/sidebandHandover.queries.js';
import { within } from './sidebandCloseStatus.js';

const log = createLogger('sideband-handover');

/** From the signal: how long this instance goes on monitoring calls nobody has taken. */
export const LISTEN_MS = 7_000;
/** From the signal: the process ends by then. Before docker's 10 s are over. */
export const EXIT_MS = 9_300;
const POLL_MS = 250;
const SETTLE_MS = 500;
/** Another instance's beat this recent means it monitors the call (it beats every 10 s). */
const BEATEN_MS = 15_000;

let handingOver = false;

/** This process is about to end: no voice call may start here. */
export const isHandingOver = (): boolean => handingOver;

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
      if (calls.held.length === 0 && calls.lost.length === 0 && !calls.opening) break;
      try {
        const rows = await within(readSidebandHolders(calls.held), left(LISTEN_MS));
        const taken = rows.filter(
          (r) => r.seen_by !== null && r.seen_by !== INSTANCE.slice(0, 80) && !isHandoverMark(r.seen_by),
        );
        for (const r of taken) if (r.age_ms < BEATEN_MS) letGo(r.session_id);
        const known = new Set(rows.map((r) => r.session_id));
        const waiting = calls.held.filter((id) => known.has(id) || !offered.has(id));
        // One that has only just begun has no row before its first beat.
        const first = calls.held.filter((id) => !known.has(id) && !offered.has(id));
        if (first.length > 0) await within(beatSidebandWatch(first, INSTANCE), left(LISTEN_MS));
        await within(releaseSidebands(calls, INSTANCE, BEATEN_MS), left(LISTEN_MS));
        for (const id of calls.held) offered.add(id);
        if (waiting.length === 0 && !calls.opening) break;
      } catch (err) {
        log.warn({ err }, 'could not offer the voice calls of this instance; it is tried again');
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, left(LISTEN_MS))));
    }
    const rest = sidebandManager.callsToHandOver().held;
    if (rest.length > 0) log.warn({ calls: rest.length }, 'nobody has taken these voice calls yet; they stay on offer');
    for (const id of rest) letGo(id);
    if (letGoOf === 0) return;
    // What was said last is stored and scored before the process ends.
    // The assistant's own words are stored without anything to wait on.
    await within(
      Promise.all([sidebandManager.turnsSettled(), new Promise((resolve) => setTimeout(resolve, SETTLE_MS))]),
      left(EXIT_MS),
    );
  } catch (err) {
    log.error({ err }, 'handing over the voice calls failed');
  }
}

/** On SIGTERM: hand over, then end the process. With no call it ends at once. */
export function installSidebandHandover(): void {
  process.once('SIGTERM', () => {
    setTimeout(() => process.exit(0), EXIT_MS);
    void handOverSidebands().finally(() => process.exit(0));
  });
}

/** For tests. */
export const _resetSidebandHandoverForTests = (): void => {
  handingOver = false;
};
