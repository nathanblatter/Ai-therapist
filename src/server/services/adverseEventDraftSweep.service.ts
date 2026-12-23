// Adverse-event drafts that were never written (ai-therapist-513).
//
// A high flag starts its adverse-event draft without waiting for it, in the
// memory of one process. A database error, a redactor that does not answer or
// a process that ends loses the draft, and nothing says so. Every few minutes
// this looks for high flags without a report and drafts them through the same
// assembler (draftAdverseEventFromCrisis), naming the exact crisis event: the
// unique index on crisis_event_id then allows one report per flag however many
// attempts there are, a slow first one included.
//
// BEHIND system_config.adverse_event_draft_retry, OFF without the row:
//   {"enabled": true}                       flags raised after the row was saved
//   {"enabled": true, "since": "<ISO time>"} flags raised from then on
// so no earlier session is drafted unless somebody writes the earlier date.
//
// One draft at a time, one app instance at a time (an advisory lock). Never
// pages. A draft still missing after NOTICE_AFTER_MS becomes one work-queue
// item per organization, not one per session or per pass.
import {
  getAeDraftRetryConfig,
  getIrbStudyOrgId,
  getMissingCrisisDrafts,
  incidentHasCrisisAdverseEvent,
  type MissingCrisisDraft,
} from '../db/index.js';
import { withSessionJudgeClaim } from '../db/sessionJudge.queries.js';
import { beginSweepTick, sweepStarted } from '../utils/sweepLiveness.js';
import { createLogger } from '../utils/logger.js';
import { draftAdverseEventFromCrisis } from './adverseEvent.service.js';
import { enqueueWorkItem } from './workQueue.service.js';

const log = createLogger('adverseEventDraftSweep');

export const AE_DRAFT_SWEEP_INTERVAL_MS = 5 * 60_000;
/** A first attempt is normally done within seconds; one that is only slow can
 *  still land after this without making a second report. */
export const AE_DRAFT_GRACE_MS = 5 * 60_000;
/** From here on a draft is filed without its excerpt when that is the only
 *  part that fails, and one that is still missing is shown to staff. */
export const AE_DRAFT_NOTICE_AFTER_MS = 30 * 60_000;
/** A draft that staff have been told about is tried again this often. */
export const AE_DRAFT_OVERDUE_RETRY_MS = 60 * 60_000;
export const AE_DRAFTS_PER_PASS = 5;
const EXCERPT_TIMEOUT_MS = 60_000;
const LIST_LIMIT = 200;

export const AE_DRAFT_MISSING_TITLE = 'Adverse event draft missing after a high-risk flag';

/** The first flag time the check covers, or null when it is off. */
export function aeDraftRetryStart(row: { value: unknown; updatedAt: Date | null } | null): Date | null {
  const value = row?.value as { enabled?: unknown; since?: unknown } | null | undefined;
  if (!value || typeof value !== 'object' || value.enabled !== true) return null;
  if (value.since !== undefined) {
    const since = typeof value.since === 'string' ? new Date(value.since) : null;
    if (since && !Number.isNaN(since.getTime())) return since;
    log.warn('adverse_event_draft_retry.since is not a time; starting from when the row was saved');
  }
  return row?.updatedAt ?? null;
}

/** Flags owed a draft. A disclosure in a recovery session is not, when its
 *  incident already had a report (the rule of the first attempt). */
async function listMissing(since: Date): Promise<MissingCrisisDraft[]> {
  const found = await getMissingCrisisDrafts({ since, graceSeconds: AE_DRAFT_GRACE_MS / 1000, limit: LIST_LIMIT });
  const owed: MissingCrisisDraft[] = [];
  for (const flag of found) {
    if (!flag.recoveryDisclosure || !(await reportedInIncident(flag))) owed.push(flag);
  }
  return owed;
}

const reportedInIncident = (flag: MissingCrisisDraft): Promise<boolean> =>
  incidentHasCrisisAdverseEvent(flag.sessionId, { eventId: flag.eventId, at: flag.flaggedAt });

const overdue = (flag: MissingCrisisDraft): boolean => Date.now() - flag.flaggedAt.getTime() > AE_DRAFT_NOTICE_AFTER_MS;

/** When this process last tried an overdue draft, by crisis event. */
const lastTried = new Map<number, number>();

async function draftMissing(since: Date): Promise<number> {
  const missing = await listMissing(since);
  for (const id of lastTried.keys()) if (!missing.some((flag) => flag.eventId === id)) lastTried.delete(id);
  const due = missing
    .filter((flag) => Date.now() - (lastTried.get(flag.eventId) ?? -Infinity) >= AE_DRAFT_OVERDUE_RETRY_MS)
    .slice(0, AE_DRAFTS_PER_PASS);

  let drafted = 0;
  for (const flag of due) {
    // Its incident may have got its report earlier in this very pass.
    if (flag.recoveryDisclosure && (await reportedInIncident(flag))) continue;
    if (overdue(flag)) lastTried.set(flag.eventId, Date.now());
    const reportId = await draftAdverseEventFromCrisis(flag.sessionId, {
      crisisEventId: flag.eventId,
      excerptTimeoutMs: EXCERPT_TIMEOUT_MS,
      allowMissingExcerpt: overdue(flag),
    });
    if (reportId !== null) drafted += 1;
  }
  if (drafted > 0) log.warn({ drafted }, 'drafted adverse-event reports that were missing');

  const late = (due.length > 0 ? await listMissing(since) : missing).filter(overdue);
  if (late.length > 0) await tellStaff(late);
  return drafted;
}

/** One open item per organization. A person who closes it is told again only
 *  about a draft that became overdue after that. */
async function tellStaff(late: MissingCrisisDraft[]): Promise<void> {
  const studyOrg = await getIrbStudyOrgId();
  const byOrg = new Map<number, MissingCrisisDraft[]>();
  for (const flag of late) {
    const org = flag.organizationId ?? studyOrg;
    if (org !== null) byOrg.set(org, [...(byOrg.get(org) ?? []), flag]);
  }
  for (const [orgId, flags] of byOrg) {
    const newest = Math.max(...flags.map((flag) => flag.flaggedAt.getTime()));
    const told = await enqueueWorkItem({
      itemType: 'adverse_event',
      severity: 'warning',
      title: AE_DRAFT_MISSING_TITLE,
      detail: { missing: flags.length, session_ids: [...new Set(flags.map((flag) => flag.sessionId))].slice(0, 20) },
      sourceTable: 'adverse_event_reports',
      sourceId: `missing_drafts:${orgId}`,
      orgId,
      reopen: true,
      reopenIfClosedBefore: new Date(newest + AE_DRAFT_NOTICE_AFTER_MS),
    });
    if (told) log.error({ orgId, crisisEventIds: flags.map((f) => f.eventId) }, 'adverse-event drafts still missing');
  }
}

/** One pass. Never throws; returns how many reports it drafted. */
export async function sweepMissingAdverseEventDrafts(): Promise<number> {
  const tick = beginSweepTick('adverse_event_draft_sweep');
  try {
    const since = aeDraftRetryStart(await getAeDraftRetryConfig());
    if (!since) return 0;
    const claim = await withSessionJudgeClaim('adverse_event_reports', 'draft_sweep', '1', () => draftMissing(since));
    return claim.acquired ? claim.result : 0;
  } catch (err) {
    tick.fail();
    log.error({ err }, 'the check for missing adverse-event drafts failed; it runs again');
    return 0;
  } finally {
    tick.end();
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Start the check (first pass one interval after start). Idempotent. */
export function startAdverseEventDraftSweeper(): void {
  if (timer) return;
  sweepStarted('adverse_event_draft_sweep', AE_DRAFT_SWEEP_INTERVAL_MS);
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void sweepMissingAdverseEventDrafts().finally(() => {
      running = false;
    });
  }, AE_DRAFT_SWEEP_INTERVAL_MS);
  timer.unref?.();
}

/** Tests: forget the timer and the retry times. */
export function _resetAdverseEventDraftSweepForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  lastTried.clear();
}
