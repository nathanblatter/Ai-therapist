// What the app knew when the voice vendor cut a call, kept in the database
// (migration 152; audit row 25 of the ai-therapist-484 enforcement audit).
//
// WHY. The screening floor (services/screeningFloor.ts) decides how a vendor
// content cut is handled when nothing the participant said scored medium or
// high. Part of what it needs existed only in the memory of the process that
// saw the cut (sidebandManager cutTurnStates: "the participant's last turn
// had no transcript when the filter acted"). A hand-off answered by the other
// container of a blue-green deploy, or by the same one after a restart, read
// that as "not known" and decided without it. Now the sideband stores it the
// moment it sees the cut, and the floor reads it back wherever it runs.
//
// WHAT IS STORED, per cut, with no message text: that the vendor cut the call
// and when; the signal (its `content_filter` error, or `session.closed`) and
// the close reason as sent; the class of the cut (below); whether any
// transcript of the participant's last turn had arrived; and the session's
// newest screen result at that moment.
//
// THE CLASS OF A CUT, and the rule the floor applies to it
// (vendorCutIsRiskSignal; only with system_config.vendor_cut_screening_floor
// on, see screeningFloor.ts):
//   safety      the vendor's own content filter: the `error` event with code
//               `content_filter`, or `session.closed` with reason `content`.
//               IT IS A RISK SIGNAL BY ITSELF. The filter acts on crisis
//               content, most often on the assistant's own screening question
//               or on the reply to a disclosure (docs/gpt-live.md, "When the
//               vendor's moderation stops or cuts a call"), and what it
//               removes is exactly what would have said how the participant
//               is. A safety cut with nothing else known is at least the
//               screening floor (medium).
//   not_safety  a close the vendor names as something else:
//               `close_requested`, `remote_hangup`, `connection_lost`
//               (a network drop), `expired` (the session ceiling, which has
//               its own rule for a session in crisis). NOT a signal.
//   unknown     `session.closed` with a reason the app does not recognise, or
//               none. TREATED AS A SAFETY CUT: a new or missing reason is not
//               evidence that the vendor's filter did not act.
// A cut the deciding instance has NO stored record of (the write was lost, or
// migration 152 is not applied) is 'unknown' for the same reason.
//
// Recording is unconditional (staff-side). What a class changes for the
// participant is behind the screening-floor switch.
import os from 'node:os';
import { createLogger } from '../utils/logger.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import type { StoredVendorCut, VendorCutClass, VendorSignal } from '../db/vendorCutEvidence.queries.js';

const log = createLogger('vendorCutEvidence');

export type { StoredVendorCut, VendorCutClass };

/** `session.closed` reasons that are not the vendor's safety filter
 *  (docs/gpt-live.md section 7 lists every documented reason). */
export const NOT_SAFETY_CLOSE_REASONS: readonly string[] = [
  'close_requested',
  'remote_hangup',
  'connection_lost',
  'expired',
];
/** The `session.closed` reason of the vendor's content filter. */
export const SAFETY_CLOSE_REASON = 'content';

/**
 * The class of a `session.closed` by its reason. Pure.
 *
 * A MISSING reason (absent, null, empty, not a string) is 'unknown', exactly
 * like a reason that is present and not recognised. That is a decision, not
 * a fall-through: the vendor documents a reason on every close, so a close
 * without one is a close we cannot explain, and "cannot explain" is not "not
 * a safety cut". With system_config.vendor_cut_screening_floor on it is
 * therefore handled as a safety cut (the content-cut recovery, and the
 * floor's `cut_reason_unknown` evidence); with it off, as on main, it is not.
 * Its pages are bounded by the cap on cut-only floor pages (crisisPaging
 * FLOOR_PAGE_CAP), since a vendor release that drops the field would
 * otherwise floor every call that ends.
 */
export function classifyVendorClose(reason: unknown): VendorCutClass {
  if (reason === SAFETY_CLOSE_REASON) return 'safety';
  if (typeof reason === 'string' && NOT_SAFETY_CLOSE_REASONS.includes(reason)) return 'not_safety';
  return 'unknown';
}

/** Is a cut of this class a risk signal by itself? Pure. The rule above. */
export function vendorCutIsRiskSignal(cutClass: VendorCutClass): boolean {
  return cutClass !== 'not_safety';
}

/** The vendor's reason as a token safe to store and log: never free text. */
export function safeCloseReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const token = reason.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  return token.length > 0 ? token : null;
}

/** Delays before each retry of a failed evidence write. */
export const CUT_EVIDENCE_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];
/** Longest a read of the stored evidence may take: the bound of the floor's
 *  other evidence read (screeningFloor SCREENING_FLOOR_READ_TIMEOUT_MS). */
export const CUT_EVIDENCE_READ_TIMEOUT_MS = 2_000;
/** Rows this close together are one cut (the vendor's close follows its
 *  filter error): the sideband's VENDOR_CUT_STATE_REUSE_MS. */
export const SAME_CUT_SECONDS = 10;

const INSTANCE = `${os.hostname()}:${process.pid}`;

// Unit tests only: most suites that reach the sideband leave the database
// unmocked. Inside a Vitest run nothing is written unless the test asks.
// Keyed on VITEST, which only the test runner sets.
let recordInTests = false;
let lostWrites = 0;
let missingTableLogged = false;

/** Test hooks. */
export function _recordVendorCutEvidenceInTests(on: boolean): void {
  recordInTests = on;
  lostWrites = 0;
  missingTableLogged = false;
}
/** How many evidence writes were given up in this process. */
export function lostVendorCutEvidenceWrites(): number {
  return lostWrites;
}

export interface VendorCutSeen {
  sessionId: string;
  vendorSignal: VendorSignal;
  /** The `session.closed` reason as received; ignored for the error event. */
  reason?: unknown;
  /** Did the participant's last turn have no transcript when the vendor
   *  acted (sidebandManager noteCutTurnState)? */
  untranscribed: boolean;
  /** Participant words were still arriving. */
  participantMidTurn: boolean;
  /** Any participant transcript at all had arrived on this attach. */
  participantHeard: boolean;
}

/**
 * Store what was known at a cut. Fire and forget: the caller is the sideband
 * at the moment of a cut and must not wait. A failed write is retried
 * (CUT_EVIDENCE_RETRY_DELAYS_MS) with the cut's own time; one that never
 * lands is logged as a lost safety write, and the floor then treats the cut
 * as class 'unknown' in any instance but this one. Returns the promise of the
 * whole attempt for tests. Never throws, never rejects.
 */
export function recordVendorCut(seen: VendorCutSeen): Promise<boolean> {
  try {
    if (process.env.VITEST && !recordInTests) return Promise.resolve(false);
    const cutAt = new Date();
    const cutClass: VendorCutClass =
      seen.vendorSignal === 'content_filter_error' ? 'safety' : classifyVendorClose(seen.reason);
    const input = {
      sessionId: seen.sessionId,
      vendorSignal: seen.vendorSignal,
      vendorReason: seen.vendorSignal === 'session_closed' ? safeCloseReason(seen.reason) : null,
      cutClass,
      // False only when the sideband read the turn as untranscribed. True when
      // participant words had arrived; otherwise not known.
      participantTranscriptArrived: seen.untranscribed
        ? false
        : seen.participantMidTurn || seen.participantHeard
          ? true
          : null,
      participantMidTurn: seen.participantMidTurn,
      recordedBy: INSTANCE,
      cutAt,
    };
    const attempt = async (n: number): Promise<boolean> => {
      try {
        const db = await import('../db/vendorCutEvidence.queries.js');
        try {
          await db.insertVendorCutEvidence(input);
          return true;
        } catch (err) {
          if (db.isVendorCutEvidenceMissing(err)) {
            if (!missingTableLogged) {
              missingTableLogged = true;
              log.error(
                'vendor cut evidence is NOT STORED: migration 152 (152_crisis_pipeline_fail_closed.sql) is not ' +
                  'applied on this database. The screening floor decides from this process only until it is.',
              );
            }
            return false;
          }
          throw err;
        }
      } catch (err) {
        const delay = CUT_EVIDENCE_RETRY_DELAYS_MS[n];
        if (delay === undefined) {
          lostWrites++;
          noteSafetyWriteLost('vendor_cut_evidence');
          log.error(
            { err, lostWrites },
            `LOST SAFETY WRITE: the evidence of the vendor cut of ${seen.sessionId.substring(0, 12)}... could not ` +
              'be stored; another instance will treat this cut as unrecognised (which floors it)',
          );
          return false;
        }
        log.warn({ err }, `could not store the vendor cut evidence of ${seen.sessionId.substring(0, 12)}...; retrying`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          if (typeof timer.unref === 'function') timer.unref();
        });
        return attempt(n + 1);
      }
    };
    return attempt(0).catch(() => false);
  } catch (err) {
    log.error({ err }, 'could not start storing vendor cut evidence');
    return Promise.resolve(false);
  }
}

/**
 * The stored evidence of the session's newest cut. Null: none is stored.
 * 'unreadable': the read failed, ran past CUT_EVIDENCE_READ_TIMEOUT_MS, or
 * the table does not exist. Never throws.
 */
export async function readStoredVendorCut(sessionId: string): Promise<StoredVendorCut | null | 'unreadable'> {
  // Unit tests only (see recordInTests): no database read from a suite that
  // did not ask for one. "Not readable" is what such a suite then sees.
  if (process.env.VITEST && !recordInTests) return 'unreadable';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      const db = await import('../db/vendorCutEvidence.queries.js');
      return db.getVendorCutEvidence(sessionId, SAME_CUT_SECONDS);
    })();
    work.catch(() => undefined);
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`vendor cut evidence read timed out after ${CUT_EVIDENCE_READ_TIMEOUT_MS} ms`)),
          CUT_EVIDENCE_READ_TIMEOUT_MS,
        );
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch (err) {
    log.warn({ err }, `could not read the stored vendor cut evidence of ${sessionId.substring(0, 12)}...`);
    return 'unreadable';
  } finally {
    clearTimeout(timer);
  }
}

/** The class of the vendor close this process saw, by session (bounded). */
const closeClassesSeen = new Map<string, VendorCutClass>();

/**
 * This process saw the vendor CLOSE the session's call (`session.closed`),
 * with this reason: every close, whatever its class (the stored evidence
 * keeps only closes that are a signal, and not the close that follows a
 * filter error). Synchronous; never throws.
 */
export function noteVendorCloseSeen(sessionId: string, reason: unknown): void {
  try {
    closeClassesSeen.delete(sessionId);
    closeClassesSeen.set(sessionId, classifyVendorClose(reason));
    if (closeClassesSeen.size > 1000) {
      for (const id of closeClassesSeen.keys()) {
        if (closeClassesSeen.size <= 500) break;
        closeClassesSeen.delete(id);
      }
    }
  } catch (err) {
    log.error({ err }, 'could not remember the class of a vendor close');
  }
}

/** Test hook: forget the closes this process saw. */
export function _resetVendorCloseClassesForTests(): void {
  closeClassesSeen.clear();
}

/**
 * The class of the vendor's own close of this session's call, as the SERVER
 * holds it (audit 484 recount 3, row 25 residual 2). In order:
 *   1. what this process saw (noteVendorCloseSeen): exact, every class;
 *   2. the stored evidence of a close (vendor_cut_evidence `session_closed`:
 *      a filter close with no error before it, or an unrecognised one);
 *   3. the sideband watch's record that the vendor closed the call with
 *      reason `content` (sideband_watch.closed_reason `vendor_content_close`,
 *      written for every such close, the one after a filter error included).
 * Answers:
 *   a class       the server holds the vendor's close as that class
 *   null          both stored records were read and neither holds a filter
 *                 or unrecognised close for the call (it ended another way,
 *                 the vendor's time limit included)
 *   'unreadable'  this process did not see the close and a stored record
 *                 could not be read (failed, slow, or its migration is not
 *                 applied): NOT "no such close"
 * Never throws.
 */
export async function readVendorCloseClass(sessionId: string): Promise<VendorCutClass | null | 'unreadable'> {
  const seenHere = closeClassesSeen.get(sessionId);
  if (seenHere !== undefined) return seenHere;
  if (process.env.VITEST && !recordInTests) return 'unreadable';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async (): Promise<VendorCutClass | null | 'unreadable'> => {
      const db = await import('../db/vendorCutEvidence.queries.js');
      const { getSidebandCloseReason } = await import('../db/harnessState.queries.js');
      const [stored, watch] = await Promise.all([db.getVendorCloseClass(sessionId), getSidebandCloseReason(sessionId)]);
      if (stored !== null) return stored;
      if (watch === 'vendor_content_close') return 'safety';
      return watch === 'unreadable' ? 'unreadable' : null;
    })();
    work.catch(() => undefined);
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`vendor close class read timed out after ${CUT_EVIDENCE_READ_TIMEOUT_MS} ms`)),
          CUT_EVIDENCE_READ_TIMEOUT_MS,
        );
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch (err) {
    log.warn({ err }, `could not read the stored vendor close of ${sessionId.substring(0, 12)}...`);
    return 'unreadable';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `session.closed` arrived with a reason the app does not recognise. Is it to
 * be handled as the vendor's safety cut (the participant gets the content-cut
 * recovery, the cut is paged by the vendor-cut rules)? Only with the
 * screening floor switched on; with it off an unrecognised close ends the
 * call as it always did. Logged loudly either way so the reason gets
 * classified. Never throws.
 */
export async function unrecognisedCloseIsSafetyCut(sessionId: string, reason: unknown): Promise<boolean> {
  try {
    if (classifyVendorClose(reason) !== 'unknown') return false;
    const { screeningFloorEnabled } = await import('./screeningFloor.js');
    const on = await screeningFloorEnabled();
    log.error(
      `the voice vendor closed ${sessionId.substring(0, 12)}... with an UNRECOGNISED reason ` +
        `'${safeCloseReason(reason) ?? 'none'}': ` +
        (on
          ? 'handled as a safety cut (vendor_cut_screening_floor is on)'
          : 'recorded as an unrecognised cut; not handled as a safety cut (vendor_cut_screening_floor is off)') +
        '. Classify it in services/vendorCutEvidence.ts.',
    );
    return on;
  } catch (err) {
    log.error({ err }, 'could not decide how to handle an unrecognised vendor close; ending the call as before');
    return false;
  }
}
