// Health of on-call paging (PRD S3): would a page reach the on-call right now?
//
// Two questions, both answered without sending anything:
//
//   configured?  The same resolution the send path uses
//                (crisisAlert.describePagingTarget): the admin switch, an
//                on-call phone, at least one channel. When this fails every
//                page is skipped, which until now was one warning line per
//                skipped page and nothing else (audit row 3).
//   delivering?  What the most recent pages did. Durable: the paging policy
//                writes one intervention_actions row per page with what each
//                channel did (db/pagingHealth.queries), so the reading
//                survives a restart and is the same in both containers of a
//                blue-green deploy. Pages that have no session row (the
//                assessor-outage and billing-cap pages) are seen in-process
//                only, through notePageDelivery.
//
// Reading:
//   degraded  not configured or switched off (detail says which), or the most
//             recent page was not accepted by every channel it was sent on:
//             'not_delivered' when no channel took it, 'channel_failed' when
//             one did and another did not (the redundancy is gone).
//   ok        configured, and the most recent page in the last
//             PAGE_EVIDENCE_LOOKBACK_MS was accepted on every channel.
//   unknown   configured, and there is NO evidence that a page gets through:
//             no page in the last PAGE_EVIDENCE_LOOKBACK_MS on record and
//             none sent by this process ('configured_no_page_evidence'), or
//             the page history could not be read ('page_history_unreadable').
//             Configured is not delivering: a wrong key, a blocked number or
//             a dead bridge all look configured. This used to read ok
//             (it used to read ok, 'configured_no_recent_page'); it is unknown (principle 2).
//
// A degraded reading from an undelivered page stays until a later page is
// accepted on every channel: there is no evidence of recovery before that. A
// test page (`npm run page:test`) runs in its own process and writes no row,
// so it does not clear the reading.
//
// Alert (healthAlert.service): ONE per incident per process, cleared on
// recovery. A failed page is already announced by crisisAlert
// (`system:on-call-paging-failed`), so that case only opens the incident; the
// configuration case, and an undelivered page found in the database after a
// restart, raise it here. Nothing here pages anyone: a pager cannot report its
// own outage, and paging for outages is an owner decision.
import { createLogger } from '../utils/logger.js';
import { getRecentPageDeliveries } from '../db/pagingHealth.queries.js';
import type { AlertDelivery } from './crisisAlert.service.js';
import { clearComponentDegraded, raiseComponentDegraded } from './healthAlert.service.js';

const log = createLogger('pagingHealth');

/** How far back a page counts as evidence of delivery. */
export const PAGE_EVIDENCE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/** How long one reading is reused. The deep health check and every open admin
 *  page ask; the answer costs one indexed read. */
export const PAGING_HEALTH_CACHE_MS = 30 * 1000;

/** Longest the page-history read may hold a health reading back. */
export const PAGING_HEALTH_READ_TIMEOUT_MS = 2000;

export interface PagingHealthSnapshot {
  status: 'ok' | 'degraded' | 'unknown';
  /** When the current status began (ISO), as far as is known. */
  since: string;
  /** Short class: 'disabled', 'no_on_call_phone', 'no_channel_configured',
   *  'not_delivered: imessage:http_502', 'channel_failed: aws_sms:timeout',
   *  'configured_no_page_evidence', 'page_history_unreadable'; null when a
   *  recent page was accepted on every channel. */
  detail: string | null;
  /** Where the reading came from. */
  source: 'config' | 'database' | 'process';
}

interface Evidence {
  at: number;
  delivered: boolean;
  failedChannels: string[];
}

let startedAt = Date.now();
// When this process first saw the current configuration state.
let configState: { ok: boolean; since: number } | null = null;
// Pages seen by this process, newest last (bounded).
const seen: Evidence[] = [];
const SEEN_MAX = 20;
let cache: { at: number; snapshot: PagingHealthSnapshot } | null = null;
let inFlight: Promise<PagingHealthSnapshot> | null = null;

/** Test hook: forget all state. */
export function _resetPagingHealthForTests(): void {
  startedAt = Date.now();
  configState = null;
  seen.length = 0;
  cache = null;
  inFlight = null;
}

/** Test hook: drop the cached reading only (what the passing of time does). */
export function _expirePagingHealthCacheForTests(): void {
  cache = null;
}

const clean = (e: Evidence): boolean => e.delivered && e.failedChannels.length === 0;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function compute(): Promise<PagingHealthSnapshot> {
  const now = Date.now();
  const { describePagingTarget } = await import('./crisisAlert.service.js');
  const target = await describePagingTarget();
  const configDetail = !target.enabled
    ? 'disabled'
    : !target.hasPhone
      ? 'no_on_call_phone'
      : !target.channels.imessage && !target.channels.aws_sms
        ? 'no_channel_configured'
        : null;
  const configOk = configDetail === null;
  if (!configState || configState.ok !== configOk) configState = { ok: configOk, since: configState ? now : startedAt };
  if (!configOk) {
    return {
      status: 'degraded',
      since: new Date(configState.since).toISOString(),
      detail: configDetail,
      source: 'config',
    };
  }

  let rows: Evidence[] = [];
  let historyRead = true;
  try {
    const found = await withTimeout(
      getRecentPageDeliveries(new Date(now - PAGE_EVIDENCE_LOOKBACK_MS)),
      PAGING_HEALTH_READ_TIMEOUT_MS,
    );
    rows = found.map((r) => ({ at: r.at.getTime(), delivered: r.delivered, failedChannels: r.failedChannels }));
  } catch (err) {
    historyRead = false;
    log.error({ err }, '[paging-health] could not read recent pages');
  }
  // Newest first. The sort is stable, so on a tie in time a page this process
  // saw later stays ahead of one it saw earlier, and ahead of its own row.
  const evidence = [...[...seen].reverse(), ...rows].sort((a, b) => b.at - a.at);
  const newest = evidence[0];
  if (!newest) {
    return historyRead
      ? {
          // Configured, and nothing has ever shown that a page arrives:
          // unknown, not ok. `since` is when this process first saw the
          // configuration, which is at the latest its start.
          status: 'unknown',
          since: new Date(configState.since).toISOString(),
          detail: 'configured_no_page_evidence',
          source: 'config',
        }
      : {
          status: 'unknown',
          since: new Date(startedAt).toISOString(),
          detail: 'page_history_unreadable',
          source: 'config',
        };
  }
  // The run of pages, newest back, that ended the same way: its oldest member
  // is since when.
  let runStart = newest;
  for (const e of evidence) {
    if (clean(e) !== clean(newest)) break;
    runStart = e;
  }
  const source = rows.some((r) => r.at === newest.at) ? 'database' : 'process';
  if (clean(newest)) return { status: 'ok', since: new Date(runStart.at).toISOString(), detail: null, source };
  const channels = newest.failedChannels.join(', ');
  return {
    status: 'degraded',
    since: new Date(runStart.at).toISOString(),
    detail: newest.delivered ? `channel_failed: ${channels}` : `not_delivered${channels ? `: ${channels}` : ''}`,
    source,
  };
}

function describe(detail: string | null): string {
  if (detail === 'disabled') return 'paging is switched off in System Config, so no page is sent';
  if (detail === 'no_on_call_phone') return 'no on-call phone is set, so every page is skipped';
  if (detail === 'no_channel_configured') {
    return 'no paging channel is configured in this environment, so every page is skipped';
  }
  if (detail?.startsWith('channel_failed')) return `the last page went out, but a channel failed (${detail})`;
  return `the last page was not delivered (${detail ?? 'not_delivered'})`;
}

function alertFor(snapshot: PagingHealthSnapshot, alreadyAnnounced: boolean): void {
  if (snapshot.status === 'degraded') {
    raiseComponentDegraded('paging', {
      since: snapshot.since,
      detail: snapshot.detail,
      message: describe(snapshot.detail),
      alreadyAnnounced,
    });
  } else if (snapshot.status === 'ok' || snapshot.detail === 'configured_no_page_evidence') {
    // No evidence either way is not degraded: whatever raised the incident
    // (a configuration problem, an undelivered page that has aged out) is
    // no longer what the reading says.
    clearComponentDegraded('paging');
  }
}

async function refresh(alreadyAnnounced: boolean): Promise<PagingHealthSnapshot> {
  try {
    const snapshot = await compute();
    cache = { at: Date.now(), snapshot };
    alertFor(snapshot, alreadyAnnounced);
    return snapshot;
  } catch (err) {
    // A reading that failed is unknown, never ok (principle 2). Not cached.
    log.error({ err }, '[paging-health] reading failed');
    return {
      status: 'unknown',
      since: new Date(startedAt).toISOString(),
      detail: 'health_read_failed',
      source: 'config',
    };
  }
}

/** The current reading, at most PAGING_HEALTH_CACHE_MS old. Raises or clears
 *  the paging alert when the status has changed. Never throws. */
export async function getPagingHealth(): Promise<PagingHealthSnapshot> {
  if (cache && Date.now() - cache.at < PAGING_HEALTH_CACHE_MS) return cache.snapshot;
  inFlight ??= refresh(false).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * A page was just sent, or skipped (called by crisisAlert for every page,
 * including the ones with no session row). Re-reads the health at once so the
 * strip and the alert do not wait for the next poll. Never throws.
 */
export async function notePageDelivery(delivery: AlertDelivery): Promise<void> {
  try {
    const attempted = delivery.skipped === null;
    if (attempted) {
      seen.push({
        at: Date.now(),
        delivered: delivery.delivered === true,
        failedChannels: delivery.channels.filter((c) => !c.ok).map((c) => `${c.channel}:${c.error ?? 'error'}`),
      });
      if (seen.length > SEEN_MAX) seen.splice(0, seen.length - SEEN_MAX);
    }
    cache = null;
    // crisisAlert announces a page with a failed channel itself
    // (reportChannelFailures); a skipped page is announced by nobody.
    const announced = attempted && delivery.channels.some((c) => !c.ok);
    await refresh(announced);
  } catch (err) {
    log.error({ err }, '[paging-health] failed to record a page');
  }
}
