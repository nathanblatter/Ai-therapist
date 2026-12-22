// Owed safety steers (harness PRD row 18a, ai-therapist-494).
//
// A clinical steer the crisis pipeline asked for on a voice session and that
// was NOT confirmed injected into the live model used to live in one Map in
// one process (crisisIntervention pendingSteers, 5 minutes), and only when
// the reason was "no socket yet": an injection that threw was simply lost. A
// restart, or the request landing on the other app instance, lost the rest.
//
// Now the debt is a row (owed_safety_steers, migration 154):
//   oweSteer            the pipeline asked and the steer did not go out
//   deliverOwedSteers   a sideband for the session is open in THIS instance:
//                       claim each open row (atomically, so two instances
//                       cannot both send it), inject it, record the outcome
//   supersedeOwedSteers a newer steer of the same or a higher rank reached
//                       the model the ordinary way
//   closeOwedSteersAtEnd / sweepOwedSteers
//                       the session ended, or the steer is older than
//                       OWED_STEER_MAX_AGE_MS: closed as never injected, with
//                       the reason, a steer row that says NOT DELIVERED, an
//                       integrity event and (medium / high / protocol /
//                       ladder) a dashboard notice
//
// What it does NOT change: which steers are requested and what they say
// (crisisPipeline / crisisIntervention decide that; the text stored is the
// text they composed). No switch: when every injection works there is never
// a row, and nothing here runs differently from before.
//
// DELIVERY IS AT LEAST ONCE, NOT EXACTLY ONCE, in one narrow case: a process
// that injected a steer and died before it could mark the row leaves a claim
// that runs out after OWED_STEER_CLAIM_SECONDS, and the steer is then sent
// once more. A steer repeated is the safe side of that failure.
//
// Tolerates migration 154 not being applied: every function answers
// 'unavailable' and the callers keep the in-memory behaviour they had.
import { beginSweepTick } from '../utils/sweepLiveness.js';
import os from 'node:os';
import { trackBackground } from '../utils/backgroundWork.js';
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import {
  claimOwedSteer,
  dropOwedSteerById,
  dropOwedSteers,
  dropOwedSteersOfEndedSession,
  dropStaleOwedSteers,
  getOpenOwedSteers,
  getSessionsWithOwedSteers,
  getSteerDebt,
  markOwedSteerInjected,
  markOwedSteersInjected,
  releaseOwedSteer,
  sessionParticipation,
  upsertOwedSteerDetailed,
  type DroppedOwedSteer,
  type OwedSteerWrite,
  type OwedSteerKind,
  type OwedSteerRow,
  type OweSteerInput,
} from '../db/harnessState.queries.js';

/**
 * The declared limit: an owed steer older than this is not injected. It is
 * the limit the in-memory hold has always had (crisisIntervention
 * PENDING_STEER_TTL_MS): a steer for something said long ago is not replayed
 * into a later reconnect. It is closed as `expired` and staff are told.
 *
 * It limits the DELIVERY of a steer that was asked for in time. A response
 * being resumed may ASK for one only within a minute of its turn
 * (crisisPipeline RESUMED_STEER_MAX_AGE_S); one it then has to leave owed is
 * dated at its turn (OweSteerInput.askedAt), so this limit runs from the turn
 * whichever path asked.
 */
export const OWED_STEER_MAX_AGE_MS = 5 * 60 * 1000;

/** How long one delivery attempt holds a row. A process that dies holding it
 *  delays the next attempt by at most this. */
export const OWED_STEER_CLAIM_SECONDS = 30;

/** Longest a delivery waits for this process's own write of the debt. */
const PENDING_WRITE_WAIT_MS = 1_500;

/** A failed write of a debt is tried once more after this long. */
export const OWED_STEER_WRITE_RETRY_MS = 1_000;

/**
 * Debts this process could NOT put in the store, by session: the write
 * failed twice, or the store kept nothing for a session this process holds a
 * live call to. Such a debt lives in this process's memory only
 * (crisisIntervention holds the copy), so it is counted here for tests and
 * the caller, and said where staff read it (noteOwedSteerNotStored).
 */
const notStored = new Map<string, { at: number; why: string }>();

/** Test hook: sessions whose debt this process could not store. */
export function _owedSteersNotStoredForTests(): Array<{ sessionId: string; why: string }> {
  return [...notStored].map(([sessionId, v]) => ({ sessionId, why: v.why }));
}

/** Does this process hold an open sideband for the session? False when unknown. Never throws. */
async function liveCallHere(sessionId: string): Promise<boolean> {
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    return sidebandManager.isConnected(sessionId) === true;
  } catch {
    return false;
  }
}

/**
 * May a steer that is not in the store be reported on this session? Only when
 * this process holds a live voice call for it (nobody else is owed one: a
 * typed chat reaches oweSteer on every high turn) and it is known to be a
 * study participant's (never a demo, sandbox or red-team session). The store
 * is what normally answers both, and here the store is what failed. A
 * session this process has beaten for is known without the database; one
 * that is not known is not reported on, because the report is a record in the
 * session's research data: the lost write is still counted (safety_writes on
 * the health strip) and logged. Never throws.
 */
async function reportable(sessionId: string): Promise<boolean> {
  if (!(await liveCallHere(sessionId))) return false;
  try {
    return (await sessionParticipation(sessionId)) === 'participant';
  } catch {
    return false;
  }
}

/**
 * A steer the pipeline asked for is NOT in the store (audit 484 recount 3,
 * path 16): the write failed twice, or the store kept nothing although this
 * process holds a live call for the session. Until now the first was a log
 * line and a counter and the second was silent, both indistinguishable from
 * "nothing owed". Recorded on the session (an integrity event; best effort,
 * it uses the same database) and told to staff once per session and reason.
 * The steer itself is still held in this process's memory and delivered from
 * there. Never throws.
 */
function noteOwedSteerNotStored(input: OweSteerInput, why: string): void {
  try {
    const { sessionId } = input;
    const prior = notStored.get(sessionId);
    notStored.set(sessionId, { at: Date.now(), why });
    if (notStored.size > 1000) {
      for (const id of notStored.keys()) {
        if (notStored.size <= 500) break;
        if (id !== sessionId) notStored.delete(id);
      }
    }
    console.error(
      `[owed-steer] ${KIND_LABEL[input.kind]} for session ${sessionId.substring(0, 12)}... is NOT STORED (${why}): ` +
        'it is held in this process only and is lost if this process stops before it is delivered.',
    );
    noteIntegrityEvent({
      sessionId,
      kind: 'pipeline_error_after_scoring',
      reason: 'safety_steer_not_stored',
      detail: { steer: input.kind, why },
    });
    if (prior && prior.why === why && Date.now() - prior.at < OWED_STEER_MAX_AGE_MS) return;
    emitHarnessStateNotice(
      sessionId,
      'steer_not_stored',
      `Not paged: ${KIND_LABEL[input.kind]} this session's risk asked for has not reached the voice model yet and could not be stored ` +
        `for a later delivery (${why === 'write_failed' ? 'the database refused the write' : 'the session record says there is no live call'}). ` +
        'It is held in the memory of one server only and is lost if that server restarts. Review the session.',
      { riskScore: num(input.detail?.riskScore) ?? null },
    );
  } catch (err) {
    console.error('[owed-steer] could not record that an owed steer is not stored:', err);
  }
}

const INSTANCE = `${os.hostname()}:${process.pid}`;

// Unit tests only (VITEST, not NODE_ENV: the red-team harness runs the real
// app with NODE_ENV=test and must keep its debts). Most suites that reach a
// caller leave the pool unmocked or mock it with a bare vi.fn(); inside a
// Vitest run nothing is stored or read unless the test asked for it, and the
// callers behave exactly as they did before this module existed.
let storeInTests = false;

/** Test hook: let the owed-steer store through to the (mocked or scratch) pool. */
export function _owedSteersInTests(on: boolean): void {
  storeInTests = on;
  pendingWrites.clear();
}

function storeDisabled(): boolean {
  return Boolean(process.env.VITEST) && !storeInTests;
}

/** This process's writes still on their way, by session: a delivery that
 *  arrives a moment after the request must see the row. */
const pendingWrites = new Map<string, Promise<unknown>>();

function chain(sessionId: string, work: () => Promise<unknown>): void {
  const prior = pendingWrites.get(sessionId) ?? Promise.resolve();
  const next = prior.then(work, work).catch((err: unknown) => {
    console.error(`[owed-steer] background write failed for ${sessionId.substring(0, 12)}...:`, err);
  });
  pendingWrites.set(sessionId, next);
  void next.finally(() => {
    if (pendingWrites.get(sessionId) === next) pendingWrites.delete(sessionId);
  });
  trackBackground(next);
}

async function settleOwnWrites(sessionId: string): Promise<void> {
  const pending = pendingWrites.get(sessionId);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PENDING_WRITE_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Wait (bounded) for this process's own background writes of the session's
 * owed steers, so a reader of the debt does not race the write that created
 * it (a response being resumed reads what became of the steer it has just
 * had to leave owed). Never throws.
 */
export async function settleOwedSteerWrites(sessionId: string): Promise<void> {
  if (storeDisabled()) return;
  try {
    await settleOwnWrites(sessionId);
  } catch {
    // The reader then reads what is there.
  }
}

/** Did this process see the session's vendor call finish? False when unknown. Never throws. */
async function callFinishedHere(sessionId: string): Promise<boolean> {
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    return (sidebandManager as { callFinished?: (id: string) => boolean }).callFinished?.(sessionId) === true;
  } catch {
    return false;
  }
}

/**
 * The pipeline asked for this steer and it did not reach the model. Stored in
 * the background: never awaited by the caller, never throws.
 *
 * Nothing is stored for a session that has no live voice call to deliver to
 * (db/harnessState.queries upsertOwedSteer: a typed chat, an ended session, a
 * call the server saw finish, a demo, sandbox or red-team session). The
 * caller does not need to know which kind of session it has.
 */
export function oweSteer(input: OweSteerInput): void {
  if (storeDisabled()) return;
  try {
    chain(input.sessionId, async () => {
      // Never to a call THIS process saw finish, whatever the database says
      // (the record of the finish may not have landed yet): asked here as
      // well as by the callers, so no path stores a debt for a finished call.
      if (await callFinishedHere(input.sessionId)) return;
      let write: OwedSteerWrite = await upsertOwedSteerDetailed(input);
      // The write failed: once more, a moment later (a dropped connection, a
      // failover). The caller holds the steer in memory meanwhile.
      if (write.outcome === 'failed') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, OWED_STEER_WRITE_RETRY_MS);
          timer.unref?.();
        });
        if (await callFinishedHere(input.sessionId)) return;
        write = await upsertOwedSteerDetailed(input);
      }
      if (write.outcome === 'failed') {
        // Counted as a lost safety write where it failed; reported on the
        // session only when a steer is really owed there.
        if (await reportable(input.sessionId)) noteOwedSteerNotStored(input, 'write_failed');
      } else if (
        write.outcome === 'not_owed' &&
        (write.reason === 'session_not_active' ||
          write.reason === 'call_closed' ||
          write.reason === 'no_session' ||
          write.reason === 'unknown') &&
        (await reportable(input.sessionId))
      ) {
        // The store says there is no live call to owe it to, and this
        // process is holding one open: the record is wrong, not the debt.
        noteOwedSteerNotStored(input, write.reason);
      } else if (write.outcome === 'stored') {
        notStored.delete(input.sessionId);
      }
      // A newer request cancels older debts of a lower level at the moment
      // it is made (the same level is replaced by the upsert itself): once
      // the protocol is asked for, an ordinary steer for an earlier turn must
      // not be what the model receives.
      if (write.outcome === 'stored' && input.kind === 'safety_protocol') {
        await dropOwedSteers(input.sessionId, ['risk_steering'], 'superseded');
      }
    });
  } catch (err) {
    console.error(`[owed-steer] could not start storing the owed ${input.kind} steer:`, err);
  }
}

/**
 * This process delivered the copy of a steer it held in memory
 * (crisisIntervention deliverPendingSteer, which sends that copy first and
 * never waits on the database to do it): the stored row of that kind is the
 * same debt, closed as injected so no instance sends it again; the protocol
 * also closes a stored ordinary steer as superseded. Waits for this
 * process's own write of the row. Never throws.
 */
export async function closeOwedAfterMemoryDelivery(
  sessionId: string,
  kind: 'safety_protocol' | 'risk_steering',
): Promise<void> {
  if (storeDisabled()) return;
  try {
    await settleOwnWrites(sessionId);
    await markOwedSteersInjected(sessionId, [kind]);
    if (kind === 'safety_protocol') await dropOwedSteers(sessionId, ['risk_steering'], 'superseded');
  } catch (err) {
    console.error(`[owed-steer] could not close the stored copy of a delivered steer:`, err);
  }
}

/**
 * This process delivered the ladder requirement from the copy it held in
 * memory (the store had no row for it when it looked): a row that landed in
 * the meantime is the same debt and is closed as injected. Never throws.
 */
export async function closeOwedLadderAfterMemoryDelivery(sessionId: string): Promise<void> {
  if (storeDisabled()) return;
  try {
    await settleOwnWrites(sessionId);
    await markOwedSteersInjected(sessionId, ['risk_check_required']);
  } catch (err) {
    console.error(`[owed-steer] could not close the stored copy of a delivered ladder requirement:`, err);
  }
}

/**
 * A steer of this rank reached the model the ordinary way: an older debt of
 * the same or a lower rank no longer answers the latest turn. In the
 * background; never throws.
 */
export function supersedeOwedSteers(sessionId: string, kinds: readonly OwedSteerKind[]): void {
  if (storeDisabled()) return;
  try {
    chain(sessionId, () => dropOwedSteers(sessionId, kinds, 'superseded'));
  } catch (err) {
    console.error('[owed-steer] could not start closing superseded steers:', err);
  }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The intervention_actions type a steer of this kind is logged under. */
function actionTypeOf(kind: OwedSteerKind): 'safety_protocol' | 'risk_steering' {
  return kind === 'safety_protocol' ? 'safety_protocol' : 'risk_steering';
}

const KIND_LABEL: Record<OwedSteerKind, string> = {
  safety_protocol: 'the safety-protocol steer',
  risk_steering: 'a risk steer',
  risk_check_required: 'the risk-ladder requirement',
};

/**
 * A debt was closed without ever reaching the model. Recorded where staff
 * read it: the steer row (NOT DELIVERED, with the reason), an integrity
 * event, and for anything but a low-level steer a dashboard notice. Never
 * throws.
 */
async function recordNeverInjected(row: DroppedOwedSteer, why: 'call_ended' | 'expired'): Promise<void> {
  const sessionId = row.session_id;
  const severity = str(row.detail.severity);
  const riskScore = num(row.detail.riskScore);
  const reason = why === 'call_ended' ? 'never_injected_call_ended' : 'never_injected_expired';
  try {
    const { logInterventionAction } = await import('./crisisDetection.service.js');
    await logInterventionAction(sessionId, actionTypeOf(row.kind), {
      riskScore,
      severity,
      delivered: false,
      reason,
      owedId: row.owed_id,
      owedForMs: Math.round(row.age_ms),
      attempts: row.attempts,
      ...(row.kind === 'risk_check_required' ? { trigger: 'risk_check_required' } : {}),
      ...(str(row.detail.subject) ? { subject: str(row.detail.subject) } : {}),
    });
  } catch (err) {
    console.error(`[owed-steer] could not record the never-injected steer of ${sessionId.substring(0, 12)}...:`, err);
  }
  noteIntegrityEvent(
    row.kind === 'risk_check_required'
      ? {
          sessionId,
          kind: 'risk_check_undelivered',
          reason: 'never_injected',
          detail: { why, owed_ms: Math.round(row.age_ms), attempts: row.attempts },
        }
      : {
          sessionId,
          kind: 'pipeline_error_after_scoring',
          reason: 'safety_steer_never_injected',
          detail: { steer: row.kind, why, owed_ms: Math.round(row.age_ms), attempts: row.attempts },
        },
  );
  console.error(
    `[owed-steer] ${KIND_LABEL[row.kind]} for session ${sessionId.substring(0, 12)}... was NEVER INJECTED ` +
      `(${why === 'call_ended' ? 'the call ended first' : `older than ${OWED_STEER_MAX_AGE_MS / 60_000} min`}; ` +
      `${row.attempts} attempt(s)).`,
  );
  // A low-level steer that never went out is on the record above; the
  // dashboard notice is kept for what a member of staff would act on.
  const noticeWorthy = row.kind !== 'risk_steering' || severity === 'medium' || severity === 'high';
  if (!noticeWorthy || !global.io) return;
  try {
    emitHarnessStateNotice(
      sessionId,
      'steer_never_injected',
      `Not paged: ${KIND_LABEL[row.kind]} this session's risk asked for never reached the voice model ` +
        `(${why === 'call_ended' ? 'the call ended before a monitoring connection could deliver it' : 'no monitoring connection could deliver it in time'}). ` +
        'Review the transcript.',
      { riskScore: riskScore ?? null },
    );
  } catch (err) {
    console.error('[owed-steer] admin broadcast failed:', err);
  }
}

export type OwedDeliveryTrigger = 'socket_ready' | 'reconnect' | 'sweep';

export interface OwedDeliveryResult {
  /** Rows this call injected. */
  delivered: OwedSteerRow[];
  /** Rows this call could not inject (still owed). */
  stillOwed: OwedSteerRow[];
  /** There was at least one open row (whatever became of it). */
  hadRows: boolean;
}

/**
 * Deliver what this session is owed, through THIS instance's sideband.
 *
 *   'unavailable'  the store is not there or could not be read: the caller
 *                  falls back to what it holds in memory
 *   otherwise      what was injected and what is still owed
 *
 * Of the safety protocol and an ordinary risk steer only the more serious is
 * sent (the other is closed as superseded), as the in-memory hold has always
 * done; the ladder requirement is sent besides, unless `ladderStillOwed`
 * says the ladder has moved on, and a row `sentFromMemory` says this process
 * has already sent is closed without a second send. A row older than OWED_STEER_MAX_AGE_MS is
 * closed as expired instead. Never throws.
 */
export async function deliverOwedSteers(
  sessionId: string,
  trigger: OwedDeliveryTrigger,
  opts: {
    ladderStillOwed?: () => Promise<boolean>;
    /**
     * This process has already sent this very debt from the copy it held in
     * memory (crisisIntervention sends that copy without waiting for a
     * delivery that is busy with the database): the row is closed as
     * injected and NOT sent a second time.
     */
    sentFromMemory?: (row: OwedSteerRow) => boolean;
  } = {},
): Promise<OwedDeliveryResult | 'unavailable'> {
  if (storeDisabled()) return 'unavailable';
  try {
    await settleOwnWrites(sessionId);
    const rows = await getOpenOwedSteers(sessionId);
    if (rows === null) return 'unavailable';
    const result: OwedDeliveryResult = { delivered: [], stillOwed: [], hadRows: rows.length > 0 };
    if (rows.length === 0) return result;

    const fresh: OwedSteerRow[] = [];
    for (const row of rows) {
      if (row.age_ms > OWED_STEER_MAX_AGE_MS) {
        const dropped = await dropOwedSteerById(row.owed_id, 'expired');
        if (dropped) await recordNeverInjected(dropped, 'expired');
      } else {
        fresh.push(row);
      }
    }

    const protocol = fresh.find((r) => r.kind === 'safety_protocol');
    const steer = fresh.find((r) => r.kind === 'risk_steering');
    if (protocol && steer) await dropOwedSteerById(steer.owed_id, 'superseded');
    let ladder = fresh.find((r) => r.kind === 'risk_check_required');
    if (ladder && opts.ladderStillOwed) {
      let owed = true;
      try {
        owed = await opts.ladderStillOwed();
      } catch {
        // Could not tell: the requirement stands.
        owed = true;
      }
      if (!owed) {
        await dropOwedSteerById(ladder.owed_id, 'superseded');
        ladder = undefined;
      }
    }

    const { sidebandManager } = await import('./sidebandManager.service.js');
    // In the order they were asked for.
    const due = [protocol ?? steer, ladder]
      .filter((r): r is OwedSteerRow => r !== undefined)
      .sort((a, b) => a.requested_at.getTime() - b.requested_at.getTime());
    for (const row of due) {
      // Only an instance that holds the session's open sideband takes the
      // row: an attempt from anywhere else would spend the claim for nothing.
      if (!sidebandManager.isConnected(sessionId)) {
        result.stillOwed.push(row);
        continue;
      }
      if (!(await claimOwedSteer(row.owed_id, INSTANCE, OWED_STEER_CLAIM_SECONDS))) continue;
      // Asked after the claim, at the last moment before the send.
      if (opts.sentFromMemory?.(row) === true) {
        await markOwedSteerInjected(row.owed_id);
        continue;
      }
      let injected = false;
      try {
        injected = await sidebandManager.tryInject(sessionId, 'system', row.steer_text, false);
      } catch (err) {
        console.error(`[owed-steer] injecting the owed steer for ${sessionId.substring(0, 12)}... failed:`, err);
        injected = false;
      }
      if (!injected) {
        await releaseOwedSteer(row.owed_id);
        result.stillOwed.push(row);
        continue;
      }
      await markOwedSteerInjected(row.owed_id);
      result.delivered.push(row);
      try {
        const { logInterventionAction } = await import('./crisisDetection.service.js');
        await logInterventionAction(sessionId, actionTypeOf(row.kind), {
          riskScore: num(row.detail.riskScore),
          severity: str(row.detail.severity),
          delivered: true,
          deliveredOn: trigger,
          heldForMs: Math.round(row.age_ms),
          owedId: row.owed_id,
          attempts: row.attempts + 1,
          ...(row.kind === 'risk_check_required' ? { trigger: 'risk_check_required' } : {}),
          ...(str(row.detail.subject) ? { subject: str(row.detail.subject) } : {}),
          ...(row.detail.crisisLine === true ? { crisisLine: 'requested' } : {}),
        });
      } catch (err) {
        console.error(`[owed-steer] could not record the late delivery for ${sessionId.substring(0, 12)}...:`, err);
      }
      console.warn(
        `[owed-steer] ${KIND_LABEL[row.kind]} owed to ${sessionId.substring(0, 12)}... was injected ` +
          `${Math.round(row.age_ms / 1000)} s late (${trigger}).`,
      );
    }
    return result;
  } catch (err) {
    console.error(`[owed-steer] delivering the owed steers of ${sessionId.substring(0, 12)}... failed:`, err);
    return 'unavailable';
  }
}

/**
 * The session's ending was reported: whatever is still owed was never
 * injected. Closed with the reason and recorded, once the session is no
 * longer active. Returns how many this call closed (0 when
 * another path closed them, or there were none); null when the store could
 * not be written. Never throws.
 */
export async function closeOwedSteersAtEnd(sessionId: string): Promise<number | null> {
  if (storeDisabled()) return null;
  try {
    await settleOwnWrites(sessionId);
    // Only when the session is in fact no longer active: an ending can be
    // reported a moment before the status changes, and a steer is not closed
    // on a call that is still running. The sweep closes what this leaves.
    const dropped = await dropOwedSteersOfEndedSession(sessionId);
    if (dropped === null) return null;
    for (const row of dropped) await recordNeverInjected(row, 'call_ended');
    return dropped.length;
  } catch (err) {
    console.error(`[owed-steer] closing the owed steers of ${sessionId.substring(0, 12)}... failed:`, err);
    return null;
  }
}

/**
 * The periodic pass any instance runs: close the debts of ended sessions and
 * the ones past the limit, and return the sessions that still hold one (the
 * caller tries to deliver to those it has a sideband for). Never throws.
 */
export async function sweepOwedSteers(): Promise<{ closed: number; sessionsOwed: string[] }> {
  if (storeDisabled()) return { closed: 0, sessionsOwed: [] };
  // Liveness (utils/sweepLiveness.ts). The store answers null when it could
  // not be read or written: that is a failed pass, not "nothing owed".
  const tick = beginSweepTick('owed_steer_sweep');
  try {
    const stale = await dropStaleOwedSteers(OWED_STEER_MAX_AGE_MS / 1000);
    let closed = 0;
    if (stale) {
      for (const row of stale.ended) await recordNeverInjected(row, 'call_ended');
      for (const row of stale.expired) await recordNeverInjected(row, 'expired');
      closed = stale.ended.length + stale.expired.length;
    }
    const sessionsOwed = await getSessionsWithOwedSteers();
    if (stale === null || sessionsOwed === null) tick.fail();
    return { closed, sessionsOwed: sessionsOwed ?? [] };
  } catch (err) {
    tick.fail();
    console.error('[owed-steer] sweep failed:', err);
    return { closed: 0, sessionsOwed: [] };
  } finally {
    tick.end();
  }
}

/**
 * What a typed hand-off needs to know about the call it continues: does the
 * chain hold a safety steer that never reached the model (still owed, or
 * closed as never injected), or a declared monitoring gap?
 *   'none'         nothing of the kind is on record
 *   'unavailable'  not read: unit tests without the store, or migration 154
 *                  is not applied (nothing was ever recorded; reported on the
 *                  health strip, and the hand-off decides without it as it
 *                  did before the store existed)
 *   'unknown'      the read failed or ran out of time: NOT "none"
 * `anyGap` (the caller passes it only with sideband_gap_enforcement on):
 * count every monitoring gap of the call handed off (the last id) in which
 * speech could have been missed, not only one on the watch row: a reconnect
 * MEASURED longer than the vendor's replay, a gap whose call state is not
 * known. A re-attach with no measured length does not count (getSteerDebt).
 * Never throws.
 */
export async function readHandoffSteerDebt(
  sessionIds: string[],
  timeoutMs: number,
  opts: { anyGap?: boolean } = {},
): Promise<{ steerNeverInjected: boolean; unmonitoredGap: boolean } | 'none' | 'unknown' | 'unavailable'> {
  if (storeDisabled()) return 'unavailable';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // This process's own writes for these sessions first, so the answer does
    // not depend on whether a background write happened to have landed.
    const debt = await Promise.race([
      Promise.all(sessionIds.map((id) => settleOwnWrites(id))).then(() => getSteerDebt(sessionIds)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`steer debt read timed out after ${timeoutMs} ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
    // Migration 154 is not applied: nothing was ever recorded, which is not
    // the same answer as "nothing is owed" (the health strip says so:
    // sidebandGapWatch noteGapStoreRead).
    if (debt === null) return 'unavailable';
    const steerNeverInjected = debt.owed + debt.neverInjected > 0;
    const gap = opts.anyGap === true ? debt.unmonitoredGap || debt.gapOnRecord : debt.unmonitoredGap;
    if (!steerNeverInjected && !gap) return 'none';
    return { steerNeverInjected, unmonitoredGap: gap };
  } catch (err) {
    console.error('[owed-steer] could not read the steer debt for a hand-off; it is unknown:', err);
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}
