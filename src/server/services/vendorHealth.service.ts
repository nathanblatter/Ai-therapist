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
import { clearComponentDegraded, raiseComponentDegraded } from './healthAlert.service.js';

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

/** Test hook: forget all state. */
export function _resetVendorHealthForTests(): void {
  startedAt = Date.now();
  okSince = null;
  state.mint = fresh();
  state.sideband = fresh();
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
  if (down.length > 0) {
    const since = Math.min(...down.map((s) => state[s].firstFailureAt ?? Date.now()));
    return {
      status: 'degraded',
      since: new Date(since).toISOString(),
      detail: down.map((s) => `${s}:${state[s].lastError ?? 'error'}`).join(', '),
      signals,
    };
  }
  if (okSince !== null) return { status: 'ok', since: new Date(okSince).toISOString(), detail: null, signals };
  return { status: 'unknown', since: new Date(startedAt).toISOString(), detail: 'no_session_since_start', signals };
}

/** A mint or a sideband attach worked. Never throws. */
export function noteVendorSuccess(signal: VendorSignal): void {
  try {
    const wasDegraded = failing('mint') || failing('sideband');
    const s = state[signal];
    s.lastSuccessAt = Date.now();
    s.consecutiveFailures = 0;
    s.firstFailureAt = null;
    s.lastError = null;
    const stillDegraded = failing('mint') || failing('sideband');
    if (stillDegraded) return;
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
