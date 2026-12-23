/**
 * Fire-and-forget work on the crisis path (a page requested through a dynamic
 * import, the record-side work of a high turn) is started without the caller
 * waiting for it: the participant's reply must not wait on an SMS. Tests do
 * need to wait for it, or one test's page lands in the next test's mocks. So
 * does a server that is told to stop (services/sidebandHandover.service.ts).
 *
 * `trackBackground` registers such a promise; `_settleBackgroundForTests`
 * resolves once every registered promise (including any started while it
 * waits) has settled. Tracking changes nothing about the work itself: the
 * promise is the one the caller already started, and an entry leaves the set
 * as soon as it settles.
 */
const inFlight = new Set<Promise<unknown>>();

/** Register a fire-and-forget promise. Callers keep their own .catch, which
 *  is where a failure is logged; tracking only notes when it has settled. */
export function trackBackground(work: Promise<unknown>): void {
  inFlight.add(work);
  const done = (): void => {
    inFlight.delete(work);
  };
  void work.then(done, done);
}

/** Participant turns that are being scored and answered: not background work
 *  (their caller waits for them), but a server that stops finishes them too. */
const turns = new Set<Promise<unknown>>();

export function trackTurn(work: Promise<unknown>): void {
  turns.add(work);
  const done = () => void turns.delete(work);
  void work.then(done, done);
}

/** Wait for tracked work, and for what that work starts, until `until` at the latest. */
export async function settleBackground(until: number): Promise<void> {
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, until - Date.now()))));
  // Finished means nothing twice, a moment apart: one step may be about to start the next.
  for (let quiet = 0; quiet < 2 && Date.now() < until; ) {
    if (inFlight.size + turns.size === 0) {
      quiet += 1;
      await wait(25);
    } else {
      quiet = 0;
      await Promise.race([Promise.allSettled([...inFlight, ...turns]), wait(until - Date.now())]);
    }
  }
}

/** Test hook: resolves when every tracked promise has settled. */
export async function _settleBackgroundForTests(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
