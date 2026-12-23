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
// BEHIND system_config.adverse_event_draft_retry, OFF without the row
// (utils/aeDraftRetryConfig.ts):
//   {"enabled": true}                        flags raised after the row was saved
//   {"enabled": true, "since": "<ISO time>"} flags raised from then on
// so no earlier session is drafted unless somebody writes the earlier time. A
// value it cannot read is off, and the health strip says so.
//
// One draft at a time, one app instance at a time (an advisory lock). Never
// pages. A draft that was tried, failed and is over NOTICE_AFTER_MS old is
// named on one work-queue item per organization, and the organization's
// researchers get one live notice (at most hourly).
import {
  getAeDraftRetryConfig,
  getIrbStudyOrgId,
  getMissingCrisisDrafts,
  incidentHasCrisisAdverseEvent,
  listWorkItemsBySourcePrefix,
  refreshOpenWorkItem,
  expireWorkItem,
  type MissingCrisisDraft,
} from '../db/index.js';
import { withSessionJudgeClaim } from '../db/sessionJudge.queries.js';
import { beginSweepTick, setSweepConfigProblem, sweepStarted } from '../utils/sweepLiveness.js';
import { createLogger } from '../utils/logger.js';
import { readAeDraftRetry } from '../utils/aeDraftRetryConfig.js';
import { broadcastAdminEventForOrg } from '../utils/adminBroadcast.js';
import {
  AE_DRAFTS_MISSING_EVENT,
  aeDraftsMissingTitle,
  type AeDraftsMissingPayload,
} from '../../shared/aeDraftsMissing.js';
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
/** An organization's researchers get at most one live notice in this time. */
export const AE_DRAFT_NOTICE_EVERY_MS = 60 * 60_000;
export const AE_DRAFTS_PER_PASS = 5;
const EXCERPT_TIMEOUT_MS = 60_000;
const LIST = { graceSeconds: AE_DRAFT_GRACE_MS / 1000, limit: 200 };

const ITEM = { itemType: 'adverse_event', sourceTable: 'adverse_event_reports' } as const;
const ITEM_PREFIX = 'missing_drafts:';

/** Flags owed a draft. A disclosure in a recovery session is not, when its
 *  incident already had a report (the rule of the first attempt). */
async function listMissing(since: Date, eventIds?: number[]): Promise<MissingCrisisDraft[]> {
  const found = await getMissingCrisisDrafts({ ...LIST, since, eventIds });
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
/** Drafts this process tried that did not result in a report. */
const triedAndFailed = new Set<number>();
/** Flags left alone because of a report filed by hand, already logged. */
const loggedFiledByHand = new Set<number>();

async function draftMissing(since: Date): Promise<number> {
  const missing = await listMissing(since);
  const stillOwed = new Set(missing.map((flag) => flag.eventId));
  for (const id of lastTried.keys()) if (!stillOwed.has(id)) lastTried.delete(id);
  for (const id of triedAndFailed) if (!stillOwed.has(id)) triedAndFailed.delete(id);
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
      late: { excerptTimeoutMs: EXCERPT_TIMEOUT_MS, allowMissingExcerpt: overdue(flag) },
    });
    if (reportId !== null) drafted += 1;
    else triedAndFailed.add(flag.eventId);
  }
  const filedByHand = await getMissingCrisisDrafts({ ...LIST, since, filedByHand: true });
  const newlySeen = filedByHand.map((flag) => flag.eventId).filter((id) => !loggedFiledByHand.has(id));
  if (newlySeen.length > 0) {
    for (const id of newlySeen) loggedFiledByHand.add(id);
    log.warn({ crisisEventIds: newlySeen }, 'high flags left alone: a report was filed by hand after the flag');
  }
  if (drafted > 0 || newlySeen.length > 0) {
    log.warn({ drafted, leftAloneFiledByHand: filedByHand.length }, 'checked for missing adverse-event drafts');
  }

  await tellStaff(due.length > 0 ? await listMissing(since) : missing);
  return drafted;
}

interface ItemDetail {
  missing: number;
  crisis_event_ids: number[];
  session_ids: string[];
  /** The drafts the live notices so far were about, and when the last went out. */
  notified_event_ids: number[];
  notified_at: string | null;
}

function readDetail(detail: unknown): ItemDetail {
  const d = (detail ?? {}) as Partial<ItemDetail>;
  return {
    missing: d.missing ?? 0,
    crisis_event_ids: d.crisis_event_ids ?? [],
    session_ids: d.session_ids ?? [],
    notified_event_ids: d.notified_event_ids ?? [],
    notified_at: d.notified_at ?? null,
  };
}

/**
 * Bring each organization's one item up to date with the drafts still missing.
 * A draft is put on it once it was tried, failed and is overdue, and leaves it
 * when its report exists; an item with none left expires. An item a person
 * closed is opened again only for a draft it did not name.
 */
async function tellStaff(inPeriod: MissingCrisisDraft[]): Promise<void> {
  const items = await listWorkItemsBySourcePrefix(ITEM.itemType, ITEM.sourceTable, ITEM_PREFIX);
  // The covered period can have moved past a draft an open item names (the
  // switch saved again without `since`): it is still missing.
  const outside = items
    .filter((item) => item.status === 'open' || item.status === 'acked')
    .flatMap((item) => readDetail(item.detail).crisis_event_ids)
    .filter((id) => !inPeriod.some((flag) => flag.eventId === id));
  const missing = [...(outside.length > 0 ? await listMissing(new Date(0), outside) : []), ...inPeriod];
  if (missing.length === 0 && items.length === 0) return;
  const studyOrg = await getIrbStudyOrgId();
  const orgOf = (flag: MissingCrisisDraft): number | null => flag.organizationId ?? studyOrg;
  const orgs = new Set<number>(items.map((item) => item.org_id));
  for (const flag of missing) {
    const org = orgOf(flag);
    if (org !== null) orgs.add(org);
  }

  for (const orgId of orgs) {
    const item = items.find((i) => i.org_id === orgId);
    const before = readDetail(item?.detail);
    const open = item?.status === 'open' || item?.status === 'acked';
    const named = new Set(item?.status === 'expired' ? [] : before.crisis_event_ids);
    const flags = missing.filter(
      (flag) =>
        orgOf(flag) === orgId && (named.has(flag.eventId) || (triedAndFailed.has(flag.eventId) && overdue(flag))),
    );
    const ids = flags.map((flag) => flag.eventId);
    const added = ids.filter((id) => !named.has(id));
    if (item && open && ids.length === 0) {
      await expireWorkItem(item.item_id);
      continue;
    }
    if (!open && added.length === 0) continue;

    const notify =
      ids.some((id) => !before.notified_event_ids.includes(id)) &&
      (before.notified_at === null || Date.now() - Date.parse(before.notified_at) >= AE_DRAFT_NOTICE_EVERY_MS);
    if (open && !notify && added.length === 0 && ids.length === named.size) continue;

    const at = new Date().toISOString();
    const write = {
      ...ITEM,
      sourceId: `${ITEM_PREFIX}${orgId}`,
      title: aeDraftsMissingTitle(ids.length),
      detail: {
        missing: ids.length,
        crisis_event_ids: ids,
        session_ids: [...new Set(flags.map((flag) => flag.sessionId))].slice(0, 20),
        notified_event_ids: notify ? ids : before.notified_event_ids,
        notified_at: notify ? at : before.notified_at,
      } satisfies ItemDetail,
    };
    const saved = open
      ? await refreshOpenWorkItem(write)
      : await enqueueWorkItem({ ...write, severity: 'warning', orgId, reopen: true });
    // Not saved (closed meanwhile, or a failure already logged): next pass.
    if (!saved || !notify) continue;
    log.error({ orgId, crisisEventIds: ids }, 'adverse-event drafts still missing');
    if (global.io) {
      const payload: AeDraftsMissingPayload = { missing: ids.length, at };
      await broadcastAdminEventForOrg(global.io, AE_DRAFTS_MISSING_EVENT, payload, orgId);
    }
  }
}

/** One pass. Never throws; returns how many reports it drafted. */
export async function sweepMissingAdverseEventDrafts(): Promise<number> {
  const tick = beginSweepTick('adverse_event_draft_sweep');
  try {
    const config = readAeDraftRetry(await getAeDraftRetryConfig());
    const future = config.state === 'on' && config.since.getTime() > Date.now();
    setSweepConfigProblem(
      'adverse_event_draft_sweep',
      config.state === 'invalid' ? 'config_invalid' : future ? 'starts_in_future' : null,
    );
    if (config.state !== 'on' || future) return 0;
    const { since } = config;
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
  triedAndFailed.clear();
  loggedFiledByHand.clear();
}
