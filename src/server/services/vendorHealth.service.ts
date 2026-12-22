// Health of the connection to the voice vendor (PRD S3), modelled on
// riskAssessorHealth.service and redactionHealth.service.
//
// Two signals, counted apart because they fail apart (a rotated key can mint
// a session and still be refused on the sideband, and the other way round):
//
//   mint      POST /v1/live/sessions for a participant's voice session
//             (routes/public/liveSession.routes). A failure is a request that
//             did not complete or that the vendor refused for a reason of its
//             own: billing cap, rate limit, overload, server error. A blocked
//             safety identifier is about one participant and is not counted.
//   sideband  the server's monitoring socket to a live session
//             (sidebandManager.service). A failure is a socket error or a
//             refused upgrade; a success is a socket that opened.
//
// A third reading, from the database and so the same in every app instance
// (harness PRD row 18, services/sidebandGapWatch.service.ts):
//
//   gap       live voice sessions with risk on record, or a safety steer still
//             owed, that NO app instance has held a monitoring connection to
//             for longer than the declared time. While there is one the
//             component reads 'degraded' with how many and the longest gap in
//             seconds (`sideband_gap:<n>_unmonitored:<s>s`), and ONE staff
//             alert is raised.
//
// The gap reading has an age. When the gap watch cannot read its store for
// several passes in a row the last reading is NOT kept (audit 484 recount 3,
// row 18 residual 5): the component reads 'unknown' with
// `sideband_gap:unreadable`, and when migration 154 is not applied on the
// database, `sideband_gap:migration_154_missing` (no gap is judged and no
// owed steer is stored there, which is not "no gaps"). That state has its OWN
// alert (healthAlert component `gap_watch`): it can last for as long as a
// migration is not applied, and it must never hold the vendor's incident open,
// because an open incident swallows the next alert ("voice sessions are
// failing to start"). One staff alert per incident; the next reading that
// works ends it.
//
// SUSTAINED_VENDOR_FAILURES failures in a row on one signal, with no success
// on that signal between them, is an incident: the component reads 'degraded'
// and ONE staff alert is raised (healthAlert.service). The next success on
// that signal ends its run; when neither signal has a run open the incident
// closes with ONE restored notice.
//
// 'unknown' until the first success: this component only learns from traffic,
// and a process that has minted nothing has not shown the vendor works.
//
// State is in-process (there is no durable record of a mint): a restart or a
// blue-green swap starts at 'unknown', and an outage that is still going is
// reported again by the next two failures.
//
// Carries the error class only (kind, HTTP status). Never a session id, never
// the vendor's error body.
import { createLogger } from '../utils/logger.js';
import { clearComponentDegraded, dropComponentIncident, raiseComponentDegraded } from './healthAlert.service.js';

const log = createLogger('vendorHealth');

/** Failures in a row on one signal that make an incident. */
export const SUSTAINED_VENDOR_FAILURES = 2;

export type VendorSignal = 'mint' | 'sideband';

export interface VendorHealthSnapshot {
  status: 'ok' | 'degraded' | 'unknown';
  /** When the current status began (ISO): the first failure of the run for
   *  degraded, the success that established ok, process start for unknown. */
  since: string;
  /** `<signal>:<error class>` of the failing signal, or null. */
  detail: string | null;
  signals: Record<VendorSignal, { consecutiveFailures: number; lastSuccessAt: string | null }>;
}

interface SignalState {
  consecutiveFailures: number;
  firstFailureAt: number | null;
  lastError: string | null;
  lastSuccessAt: number | null;
}

const fresh = (): SignalState => ({
  consecutiveFailures: 0,
  firstFailureAt: null,
  lastError: null,
  lastSuccessAt: null,
});

let startedAt = Date.now();
let okSince: number | null = null;
const state: Record<VendorSignal, SignalState> = { mint: fresh(), sideband: fresh() };
/** Sessions declared unmonitored right now, as the gap watch last read them. */
let gap: { sessions: number; longestGapMs: number; since: number } | null = null;
/** The gap watch cannot read its store: the reading above is not current. */
export type GapUnreadableWhy = 'unreadable' | 'migration_154_missing';
let gapUnknown: { why: GapUnreadableWhy; since: number } | null = null;
/** The open `vendor` incident was raised for unmonitored sessions, not for a
 *  failing signal: a signal that starts failing meanwhile is still announced. */
let incidentIsGap = false;

/** Test hook: forget all state. */
export function _resetVendorHealthForTests(): void {
  startedAt = Date.now();
  okSince = null;
  state.mint = fresh();
  state.sideband = fresh();
  gap = null;
  gapUnknown = null;
  incidentIsGap = false;
}

function failing(signal: VendorSignal): boolean {
  return state[signal].consecutiveFailures >= SUSTAINED_VENDOR_FAILURES;
}

/** A short, storable class for a failure: letters, digits, `_` only. */
function errorClass(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .slice(0, 40);
  return cleaned || 'error';
}

/** The current reading. Cheap and synchronous. */
export function vendorHealthSnapshot(): VendorHealthSnapshot {
  const signals = {
    mint: {
      consecutiveFailures: state.mint.consecutiveFailures,
      lastSuccessAt: state.mint.lastSuccessAt ? new Date(state.mint.lastSuccessAt).toISOString() : null,
    },
    sideband: {
      consecutiveFailures: state.sideband.consecutiveFailures,
      lastSuccessAt: state.sideband.lastSuccessAt ? new Date(state.sideband.lastSuccessAt).toISOString() : null,
    },
  };
  const down = (['mint', 'sideband'] as const).filter(failing);
  if (down.length > 0 || gap !== null) {
    const since = Math.min(...down.map((s) => state[s].firstFailureAt ?? Date.now()), ...(gap ? [gap.since] : []));
    return {
      status: 'degraded',
      since: new Date(since).toISOString(),
      detail: [
        ...down.map((s) => `${s}:${state[s].lastError ?? 'error'}`),
        ...(gap ? [`sideband_gap:${gap.sessions}_unmonitored:${Math.round(gap.longestGapMs / 1000)}s`] : []),
        ...(gapUnknown ? [`sideband_gap:${gapUnknown.why}`] : []),
      ].join(', '),
      signals,
    };
  }
  // Nothing is known to be failing, and whether a live call is unmonitored is
  // not known either: that is not 'ok'.
  if (gapUnknown !== null) {
    return {
      status: 'unknown',
      since: new Date(gapUnknown.since).toISOString(),
      detail: `sideband_gap:${gapUnknown.why}`,
      signals,
    };
  }
  if (okSince !== null) return { status: 'ok', since: new Date(okSince).toISOString(), detail: null, signals };
  return { status: 'unknown', since: new Date(startedAt).toISOString(), detail: 'no_session_since_start', signals };
}

/** A mint or a sideband attach worked. Never throws. */
export function noteVendorSuccess(signal: VendorSignal): void {
  try {
    const wasFailing = failing('mint') || failing('sideband');
    const wasDegraded = wasFailing || gap !== null;
    const s = state[signal];
    s.lastSuccessAt = Date.now();
    s.consecutiveFailures = 0;
    s.firstFailureAt = null;
    s.lastError = null;
    const stillDegraded = failing('mint') || failing('sideband') || gap !== null;
    if (stillDegraded) {
      // What is left open is the unmonitored sessions' incident: the next
      // failure of a signal is announced, not swallowed by it.
      if (wasFailing && !failing('mint') && !failing('sideband')) incidentIsGap = true;
      return;
    }
    if (wasDegraded || okSince === null) okSince = Date.now();
    if (wasDegraded) clearComponentDegraded('vendor');
  } catch (err) {
    log.error({ err }, '[vendor] failed to record a vendor success');
  }
}

/** A mint or a sideband attach failed. `error` is a class ('quota',
 *  'timeout', 'http_401'), never a message. Never throws. */
export function noteVendorFailure(signal: VendorSignal, error: string): void {
  try {
    const s = state[signal];
    s.consecutiveFailures += 1;
    s.firstFailureAt ??= Date.now();
    s.lastError = errorClass(error);
    if (!failing(signal)) return;
    okSince = null;
    if (incidentIsGap) {
      dropComponentIncident('vendor');
      incidentIsGap = false;
    }
    const snapshot = vendorHealthSnapshot();
    raiseComponentDegraded('vendor', {
      since: snapshot.since,
      detail: snapshot.detail,
      message:
        signal === 'mint'
          ? `voice sessions are failing to start (${s.lastError}, ${s.consecutiveFailures} in a row)`
          : `the monitoring connection to live voice sessions is failing (${s.lastError}, ${s.consecutiveFailures} in a row)`,
    });
  } catch (err) {
    log.error({ err }, '[vendor] failed to record a vendor failure');
  }
}

/**
 * The gap watch's reading: how many live sessions with risk on record (or an
 * owed safety steer) have no monitoring connection in any app instance, and
 * the longest such gap. Zero sessions closes it. Raises ONE staff alert when
 * the first session is declared and one restored notice when none is left
 * (healthAlert.service: a log line and a dashboard event, never a page).
 * Never throws.
 */
export function noteSidebandGapSessions(reading: { sessions: number; longestGapMs: number; since: Date | null }): void {
  try {
    // A reading that worked: the store is readable again.
    if (gapUnknown !== null) {
      gapUnknown = null;
      clearComponentDegraded('gap_watch');
    }
    if (reading.sessions <= 0) {
      if (gap === null) return;
      gap = null;
      incidentIsGap = false;
      if (failing('mint') || failing('sideband')) return;
      if (okSince === null && (state.mint.lastSuccessAt !== null || state.sideband.lastSuccessAt !== null)) {
        okSince = Date.now();
      }
      clearComponentDegraded('vendor');
      return;
    }
    const opened = gap === null;
    gap = {
      sessions: reading.sessions,
      longestGapMs: Math.max(0, reading.longestGapMs),
      since: gap?.since ?? reading.since?.getTime() ?? Date.now(),
    };
    if (!opened) return;
    const snapshot = vendorHealthSnapshot();
    const raised = raiseComponentDegraded('vendor', {
      since: snapshot.since,
      detail: snapshot.detail,
      message:
        `${reading.sessions} live voice session(s) with risk on record have had no monitoring connection for ` +
        `${Math.round(gap.longestGapMs / 1000)} s: the server cannot steer the model or run its tools there`,
    });
    if (raised) incidentIsGap = true;
  } catch (err) {
    log.error({ err }, '[vendor] failed to record the sideband gap reading');
  }
}

/**
 * The gap watch could not read its store (for several passes in a row, or
 * because migration 154 is not applied): the last gap reading is dropped and
 * the component reads 'unknown', never the value it last had. Raises ONE
 * staff alert of its own when it starts (healthAlert.service component
 * `gap_watch`: a log line and a dashboard event, never a page), and leaves
 * the vendor's incident to the vendor's signals; noteSidebandGapSessions ends
 * it. Never throws.
 */
export function noteSidebandGapUnreadable(why: GapUnreadableWhy): void {
  try {
    if (gapUnknown !== null && gapUnknown.why === why) return;
    const opened = gapUnknown === null;
    gapUnknown = { why, since: gapUnknown?.since ?? Date.now() };
    // The reading it replaces was taken before the store went away. An
    // incident raised on it is forgotten, not announced as over.
    gap = null;
    if (incidentIsGap) {
      dropComponentIncident('vendor');
      incidentIsGap = false;
    }
    if (okSince === null && !failing('mint') && !failing('sideband')) {
      if (state.mint.lastSuccessAt !== null || state.sideband.lastSuccessAt !== null) okSince = Date.now();
    }
    if (!opened) return;
    raiseComponentDegraded('gap_watch', {
      since: new Date(gapUnknown.since).toISOString(),
      detail: `sideband_gap:${why}`,
      message:
        why === 'migration_154_missing'
          ? 'monitoring gaps on live voice sessions are NOT being judged and owed safety steers are NOT stored: ' +
            'migration 154 is not applied on this database'
          : 'the server cannot read whether live voice sessions have a monitoring connection ' +
            '(the gap watch has not been able to read its store); the last reading is no longer shown',
    });
  } catch (err) {
    log.error({ err }, '[vendor] failed to record that the sideband gap reading is unreadable');
  }
}
