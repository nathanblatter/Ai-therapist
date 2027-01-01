// Work-queue producer service (caseworker portal, spec sections 3 and 5).
// enqueueWorkItem is the SINGLE ENTRY POINT for creating work items: it
// resolves client -> org/sandbox, inserts idempotently, fans out socket
// events, and calls notification.service (the only caller of that service).
// Best-effort by design: it NEVER throws into producers — a queue failure
// must not break the crisis pipeline, escalation flow, or messaging path
// that called it.
//
// Also owns the sweeps (spec section 5 producers with no source row):
//   - daily work-item sweep: inactivity / screener_worsening /
//     screener_trend / message_unread_stale items + expiry reconciliation,
//   - hourly digest sweep (delegates to notification.service).
// Sweep SQL lives here with direct pool access, matching the
// dataRetention/contentWipe sweep-service pattern.
import { pool } from '../config/db.js';
import {
  insertWorkItem,
  getSessionAccessInfo,
  getUserById,
  getCareTeam,
  getIrbStudyOrgId,
  getOrgTherapistIds,
  getOrgResearcherIds,
  listScreenerTrendReadings,
  expireScreenerTrendItems,
  type ScreenerTrendReadingRow,
  type WorkItemRow,
  type WorkItemType,
  type WorkItemSeverity,
} from '../db/index.js';
import type { CareTeamRole, StaffCommsRole } from '../../shared/roles.js';
import { therapistRoom, caseworkerRoom, researcherRoomForOrg } from '../utils/adminBroadcast.js';
import { denverDateStamp } from '../utils/timezoneHelpers.js';
import { notifyWorkItem, runDigestSweep, type NotificationRecipient } from './notification.service.js';
import { createLogger } from '../utils/logger.js';
import {
  evaluateScreenerTrend,
  MAX_GAP_DAYS,
  RECENCY_DAYS,
  SCREENING_CUTOFF,
  SUSTAINED_RUN_LENGTH,
  TREND_SCALES,
  type ScreenerReading,
  type TrendScale,
} from '../utils/screenerTrend.js';

const log = createLogger('workQueue');

export interface EnqueueWorkItemOptions {
  itemType: WorkItemType;
  severity?: WorkItemSeverity;
  /** In-app title. May reference the client; NEVER copied into email. */
  title: string;
  /** Reason payload; NEVER transcript/message text. */
  detail?: unknown;
  sourceTable: string;
  sourceId: string;
  clientId?: number | null;
  /** Fallback client resolution when the producer only has a session id. */
  sessionId?: string | null;
  /** Resolved from the client's row when absent. */
  orgId?: number | null;
  /** NULL assignee = pool item for the client's care team. */
  assigneeId?: number | null;
  assigneeRole?: StaffCommsRole | null;
  /** Resolved from users.is_sandbox when absent. */
  isSandbox?: boolean;
  /** Fan the socket/notification recipients out to EVERY therapist in the
   *  item's org (spec 072: emergency escalation with no assignee — a
   *  caseworker-only care team must still reach someone who can act). */
  notifyOrgTherapists?: boolean;
  /** Notify all org care-team members (therapists + caseworkers), used for
   *  emergency unassigned escalations in caseworker-led / welfare orgs. */
  notifyOrgCareTeam?: boolean;
  /** Reactivate a resolved/expired item with the same source key instead of
   *  no-opping (crisis re-flag, escalation reopen, renewed inactivity). The
   *  reactivated item re-notifies; open/acked duplicates stay silent. */
  reopen?: boolean;
  /** With `reopen`: only an item closed BEFORE this moment is reactivated
   *  (db insertWorkItem). */
  reopenIfClosedBefore?: Date;
}

async function resolveRecipients(
  item: WorkItemRow,
  assigneeRole: StaffCommsRole | null | undefined,
): Promise<NotificationRecipient[]> {
  const recipients: NotificationRecipient[] = [];
  if (item.assignee_id !== null) {
    recipients.push({ userId: item.assignee_id, role: assigneeRole ?? item.assignee_role ?? null });
  } else if (item.client_id !== null) {
    const team = await getCareTeam(item.client_id);
    recipients.push(...team.map((member) => ({ userId: member.member_id, role: member.member_role })));
  }
  // Study-team fan-out: participant_withdrawal is a study-coordination item,
  // and research participants typically have no assignee and no care team —
  // without this every withdrawal notification silently went to nobody.
  // The recipients are the researchers of the ITEM's organization (the
  // participant's own), never another organization's (ai-therapist-498).
  if (item.item_type === 'participant_withdrawal') {
    const seen = new Set(recipients.map((r) => r.userId));
    for (const researcherId of await getOrgResearcherIds(item.org_id)) {
      if (!seen.has(researcherId)) {
        recipients.push({ userId: researcherId, role: 'researcher' });
      }
    }
  }
  // screener_trend for a participant with NO care team (the IRB study
  // population): the item is only visible in the researcher org view, so the
  // org's researchers are the recipients. Org-scoped, and only when there is
  // nobody else: a client with a care team never fans out to researchers.
  if (item.item_type === 'screener_trend' && recipients.length === 0) {
    for (const researcherId of await getOrgResearcherIds(item.org_id)) {
      recipients.push({ userId: researcherId, role: 'researcher' });
    }
  }
  return recipients;
}

async function emitToRecipients(event: string, item: WorkItemRow, recipients: NotificationRecipient[]): Promise<void> {
  const io = global.io;
  if (!io) return;
  // Payload is the work_items row: transcript-free by construction (spec s5).
  // Researcher recipients share one room, the researcher room of the item's
  // organization (like live crisis events), so the room set is deduped to
  // avoid double emits. If that room cannot be resolved the researchers are
  // skipped (the item is still in their queue and notified), never widened
  // to another organization's room.
  const rooms = new Set<string>();
  for (const recipient of recipients) {
    if (recipient.role === 'caseworker') rooms.add(caseworkerRoom(recipient.userId));
    else if (recipient.role === 'therapist') rooms.add(therapistRoom(recipient.userId));
  }
  if (recipients.some((recipient) => recipient.role === 'researcher')) {
    try {
      rooms.add(await researcherRoomForOrg(item.org_id));
    } catch (err) {
      log.error({ err, itemId: item.item_id }, `[queue] researcher room unresolved; ${event} not sent to researchers`);
    }
  }
  for (const room of rooms) io.to(room).emit(event, item);
}

/**
 * Create a work item (idempotent on item_type+source_table+source_id) and
 * fan out sockets + notifications to the assignee or the client's care team.
 * Returns the created row, or null when the item already existed or anything
 * failed (logged). NEVER throws.
 */
export async function enqueueWorkItem(opts: EnqueueWorkItemOptions): Promise<WorkItemRow | null> {
  try {
    let clientId = opts.clientId ?? null;
    if (clientId === null && opts.sessionId) {
      const session = await getSessionAccessInfo(opts.sessionId);
      const raw = session?.user_id;
      clientId = raw === null || raw === undefined ? null : Number(raw);
      if (clientId !== null && !Number.isInteger(clientId)) clientId = null;
    }

    const client = clientId !== null ? await getUserById(clientId) : null;
    const orgId = opts.orgId ?? client?.organization_id ?? (await getIrbStudyOrgId());
    if (typeof orgId !== 'number') {
      log.error(
        { itemType: opts.itemType, sourceId: opts.sourceId },
        '[queue] could not resolve org for work item; dropping',
      );
      return null;
    }
    const isSandbox = opts.isSandbox ?? client?.is_sandbox ?? false;

    const item = await insertWorkItem({
      orgId,
      clientId,
      assigneeId: opts.assigneeId ?? null,
      assigneeRole: opts.assigneeRole ?? null,
      itemType: opts.itemType,
      severity: opts.severity ?? 'info',
      title: opts.title,
      detail: opts.detail,
      sourceTable: opts.sourceTable,
      sourceId: opts.sourceId,
      isSandbox,
      reopen: opts.reopen,
      ...(opts.reopenIfClosedBefore ? { reopenIfClosedBefore: opts.reopenIfClosedBefore } : {}),
    });
    if (!item) return null; // idempotent duplicate (still open/acked): no re-notify

    const recipients = await resolveRecipients(item, opts.assigneeRole);
    if (opts.notifyOrgTherapists) {
      // Emergency org fan-out (spec 072): every org therapist gets the work
      // item's socket event + notification, not just the care team.
      const seen = new Set(recipients.map((r) => r.userId));
      for (const therapistId of await getOrgTherapistIds(orgId)) {
        if (!seen.has(therapistId)) {
          recipients.push({ userId: therapistId, role: 'therapist' });
        }
      }
    }
    if (
      opts.notifyOrgCareTeam ||
      (recipients.length === 0 && (item.item_type === 'crisis_flag' || item.item_type === 'message_crisis'))
    ) {
      // Caseworker-led / unassigned-client safety net: never let a crisis flag
      // or emergency escalation in a therapist-less welfare org drop to 0 staff.
      const { isCaseworkerLedOrg } = await import('../utils/orgConfig.js');
      if (opts.notifyOrgCareTeam || (await isCaseworkerLedOrg(orgId))) {
        const { getOrgCareTeamIds } = await import('../db/index.js');
        const seen = new Set(recipients.map((r) => r.userId));
        for (const member of await getOrgCareTeamIds(orgId)) {
          if (!seen.has(member.userid)) {
            recipients.push({ userId: member.userid, role: member.role });
          }
        }
      }
    }
    await emitToRecipients('work_item:new', item, recipients);
    await notifyWorkItem(item, recipients);
    return item;
  } catch (err) {
    log.error({ err, itemType: opts.itemType, sourceId: opts.sourceId }, '[queue] enqueueWorkItem failed');
    return null;
  }
}

/**
 * Fan out a work_item:updated socket event after an ack/resolve (called by
 * workQueue.routes). Best-effort; never throws.
 */
export async function emitWorkItemUpdated(item: WorkItemRow): Promise<void> {
  try {
    const recipients = await resolveRecipients(item, item.assignee_role);
    await emitToRecipients('work_item:updated', item, recipients);
  } catch (err) {
    log.error({ err, itemId: item.item_id }, '[queue] emitWorkItemUpdated failed');
  }
}

// ---------------------------------------------------------------------------
// Daily work-item sweep
// ---------------------------------------------------------------------------

export interface SweepThresholds {
  inactivity_days: number;
  screener_worsen_delta: number;
  stale_unread_days: number;
}

export const DEFAULT_SWEEP_THRESHOLDS: SweepThresholds = {
  inactivity_days: 14,
  screener_worsen_delta: 5,
  stale_unread_days: 3,
};

/**
 * Daily producer + reconciliation sweep (spec section 5):
 *   inactivity          ONE pool item per client with a care team and no
 *                       session in `inactivity_days` (synthetic per-client
 *                       source id; an already-open item is refreshed as a
 *                       no-op, never duplicated; open items auto-expire on
 *                       re-engagement and reactivate if inactivity recurs)
 *   screener_worsening  pool item when a client's latest screener score rose
 *                       by >= delta vs the previous response (last 30 days)
 *   screener_trend      pool item describing a PHQ-2/GAD-2 cutoff crossing or
 *                       sustained increase (runScreenerTrendSweep; one live
 *                       item per client+scale, expired on recovery)
 *   message_unread_stale item for the thread clinician when a participant
 *                       message has sat unread for `stale_unread_days`
 * All inserts go through enqueueWorkItem (idempotent + notification choke
 * point). Never throws.
 */
export async function runWorkItemSweep(
  thresholds: SweepThresholds = DEFAULT_SWEEP_THRESHOLDS,
  now: Date = new Date(), // scheduler passes it; screener_trend recency uses it
): Promise<void> {
  // --- inactivity: expire stale items for re-engaged clients first ---------
  try {
    await pool.query(
      `UPDATE work_items wi SET status = 'expired'
       WHERE wi.item_type = 'inactivity' AND wi.status IN ('open', 'acked')
         AND EXISTS (
           SELECT 1 FROM therapy_sessions ts
           WHERE ts.user_id = wi.client_id
             AND ts.created_at > now() - ($1 || ' days')::interval
         )`,
      [thresholds.inactivity_days],
    );
  } catch (err) {
    log.error({ err }, '[sweep] inactivity expiry failed');
  }

  try {
    const inactive = await pool.query<{ client_id: number }>(
      `SELECT DISTINCT tc.client_id
       FROM therapist_clients tc
       JOIN users u ON u.userid = tc.client_id
       WHERE EXISTS (SELECT 1 FROM therapy_sessions ts WHERE ts.user_id = tc.client_id)
         AND NOT EXISTS (
           SELECT 1 FROM therapy_sessions ts
           WHERE ts.user_id = tc.client_id
             AND ts.created_at > now() - ($1 || ' days')::interval
         )`,
      [thresholds.inactivity_days],
    );
    for (const row of inactive.rows) {
      // Per-CLIENT source id (no date): one open inactivity item per client.
      // While it stays open the daily re-detection is an idempotent no-op;
      // after it expires on re-engagement (or is resolved), a recurrence
      // reactivates the same row and notifies again (reopen).
      await enqueueWorkItem({
        itemType: 'inactivity',
        severity: 'info',
        title: `No sessions in ${thresholds.inactivity_days}+ days`,
        detail: { days_threshold: thresholds.inactivity_days },
        sourceTable: 'therapy_sessions',
        sourceId: `inactivity:${row.client_id}`,
        clientId: row.client_id,
        reopen: true,
      });
    }
  } catch (err) {
    log.error({ err }, '[sweep] inactivity producer failed');
  }

  // --- screener_worsening --------------------------------------------------
  try {
    const worsening = await pool.query<{
      client_id: number;
      scale: string;
      latest_score: number;
      previous_score: number;
      latest_at: string;
    }>(
      `WITH ranked AS (
         SELECT ts.user_id AS client_id, sr.scale, sr.score, sr.created_at,
                ROW_NUMBER() OVER (PARTITION BY ts.user_id, sr.scale
                                   ORDER BY sr.created_at DESC) AS rn
         FROM scale_responses sr
         JOIN therapy_sessions ts ON ts.session_id = sr.session_id
         WHERE ts.user_id IS NOT NULL
       )
       SELECT cur.client_id, cur.scale,
              cur.score AS latest_score, prev.score AS previous_score,
              cur.created_at::date::text AS latest_at
       FROM ranked cur
       JOIN ranked prev ON prev.client_id = cur.client_id
                        AND prev.scale = cur.scale AND prev.rn = 2
       WHERE cur.rn = 1
         AND cur.score - prev.score >= $1
         AND cur.created_at > now() - INTERVAL '30 days'
         AND EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.client_id = cur.client_id)`,
      [thresholds.screener_worsen_delta],
    );
    for (const row of worsening.rows) {
      await enqueueWorkItem({
        itemType: 'screener_worsening',
        severity: 'warning',
        title: `${row.scale} score worsening (+${row.latest_score - row.previous_score})`,
        detail: {
          scale: row.scale,
          latest_score: row.latest_score,
          previous_score: row.previous_score,
        },
        sourceTable: 'scale_responses',
        sourceId: `screener:${row.client_id}:${row.scale}:${row.latest_at}`,
        clientId: row.client_id,
      });
    }
  } catch (err) {
    log.error({ err }, '[sweep] screener_worsening producer failed');
  }

  // --- screener_trend ------------------------------------------------------
  await runScreenerTrendSweep(now);

  // --- message_unread_stale ------------------------------------------------
  try {
    const stale = await pool.query<{
      thread_id: number;
      client_id: number;
      clinician_id: number;
      clinician_role: CareTeamRole;
      last_message_id: number;
      unread_count: number;
    }>(
      `SELECT t.thread_id, t.client_id, t.clinician_id, t.clinician_role,
              MAX(tm.message_id) AS last_message_id, COUNT(*)::int AS unread_count
       FROM message_threads t
       JOIN thread_messages tm ON tm.thread_id = t.thread_id
                               AND tm.sender_id = t.client_id
       WHERE tm.created_at < now() - ($1 || ' days')::interval
         AND tm.message_id > COALESCE(
           (SELECT trs.last_read_message_id FROM thread_read_state trs
            WHERE trs.thread_id = t.thread_id AND trs.user_id = t.clinician_id), 0)
       GROUP BY t.thread_id, t.client_id, t.clinician_id, t.clinician_role`,
      [thresholds.stale_unread_days],
    );
    for (const row of stale.rows) {
      await enqueueWorkItem({
        itemType: 'message_unread_stale',
        severity: 'info',
        title: `Unread client messages for ${thresholds.stale_unread_days}+ days`,
        detail: { thread_id: row.thread_id, unread_count: row.unread_count },
        sourceTable: 'message_threads',
        sourceId: `thread:${row.thread_id}:${row.last_message_id}`,
        clientId: row.client_id,
        assigneeId: row.clinician_id,
        assigneeRole: row.clinician_role,
      });
    }
  } catch (err) {
    log.error({ err }, '[sweep] message_unread_stale producer failed');
  }
}

/** Readings fetched per client and scale: the rules look at most 3 back. */
const SCREENER_TREND_READINGS_PER_SCALE = SUSTAINED_RUN_LENGTH;
/** Enough history that a 3-reading run with maximal gaps still fits. */
const SCREENER_TREND_LOOKBACK_DAYS = RECENCY_DAYS + 2 * MAX_GAP_DAYS;

export function screenerTrendSourceId(clientId: number, scale: TrendScale, latestResponseId: number): string {
  return `screener_trend:${clientId}:${scale}:${latestResponseId}`;
}

/**
 * screener_trend producer (part of the daily sweep; idea ai-therapist-87).
 * Evaluates each care-team client's PHQ-2 and GAD-2 series with the pure
 * rules in utils/screenerTrend.ts and keeps at most ONE live item per
 * client+scale:
 *   worsening  -> enqueue a pool item keyed on the LATEST reading's response
 *                 id (no reopen). Re-running with no new reading is an
 *                 idempotent no-op, and an item the clinician resolved stays
 *                 resolved: a persisting trend never re-files. A newer reading
 *                 that is still worsening is new information: it files a new
 *                 item and expires the superseded one.
 *   recovered  -> expire the open/acked item(s) for that client+scale.
 *   no_change / insufficient_data -> leave everything as is (a stale series
 *                 neither raises nor clears; the clinician resolves).
 * Pool items reach the client's care team through the same caseload
 * visibility as screener_worsening; a real participant with no care team
 * (the IRB study population) is covered too, and that item goes to the
 * org's researchers (org view + notification). Demo/harness sessions,
 * withdrawn participants and care-team-less sandbox or staff accounts are
 * never read (listScreenerTrendReadings). Descriptive only: this is independent of
 * crisis detection and never touches crisis state. Never throws.
 */
export async function runScreenerTrendSweep(now: Date = new Date()): Promise<void> {
  let readings: ScreenerTrendReadingRow[];
  try {
    readings = await listScreenerTrendReadings(SCREENER_TREND_LOOKBACK_DAYS, SCREENER_TREND_READINGS_PER_SCALE);
  } catch (err) {
    log.error({ err }, '[sweep] screener_trend readings query failed');
    return;
  }

  const series = new Map<string, { clientId: number; scale: TrendScale; readings: ScreenerReading[] }>();
  for (const row of readings) {
    if (!(TREND_SCALES as readonly string[]).includes(row.scale)) continue;
    const scale = row.scale as TrendScale;
    const key = `${row.client_id}:${scale}`;
    let entry = series.get(key);
    if (!entry) {
      entry = { clientId: row.client_id, scale, readings: [] };
      series.set(key, entry);
    }
    entry.readings.push({ responseId: row.response_id, score: row.score, administeredAt: row.created_at });
  }

  for (const { clientId, scale, readings: clientReadings } of series.values()) {
    try {
      const result = evaluateScreenerTrend(scale, clientReadings, now);
      if (result.status === 'worsening') {
        const sourceId = screenerTrendSourceId(clientId, scale, result.latestResponseId);
        await enqueueWorkItem({
          itemType: 'screener_trend',
          severity: 'warning',
          title: result.observation,
          detail: {
            scale,
            rules: result.rules,
            scores: result.scores,
            from_score: result.fromScore,
            to_score: result.toScore,
            cutoff: SCREENING_CUTOFF,
            latest_response_id: result.latestResponseId,
            latest_at: result.latestAt,
            observation: result.observation,
            kind: 'descriptive_self_report_screening_trend',
          },
          sourceTable: 'scale_responses',
          sourceId,
          clientId,
        });
        await expireAndAnnounce(clientId, scale, sourceId);
      } else if (result.status === 'recovered') {
        await expireAndAnnounce(clientId, scale, null);
      }
    } catch (err) {
      log.error({ err, clientId, scale }, '[sweep] screener_trend evaluation failed');
    }
  }
}

async function expireAndAnnounce(clientId: number, scale: TrendScale, keepSourceId: string | null): Promise<void> {
  const expired = await expireScreenerTrendItems(clientId, scale, keepSourceId);
  for (const item of expired) await emitWorkItemUpdated(item);
}

// ---------------------------------------------------------------------------
// Scheduler (registered from src/server/index.ts by the integration slice)
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000;
const WORK_ITEM_SWEEP_HOUR = 6; // America/Denver, matching digest defaults
// First tick fires shortly after boot (jittered) so sub-hour restarts cannot
// starve the digest sweep or skip the daily sweep for a whole day.
const INITIAL_TICK_MAX_JITTER_MS = 2 * 60 * 1000;
const SWEEP_STATE_KEY = 'work_queue.last_sweep_date';
let schedulerTimer: NodeJS.Timeout | null = null;
let initialTickTimer: NodeJS.Timeout | null = null;
let lastWorkItemSweepDate: string | null = null;

/**
 * Atomically claim today's daily sweep in system_config. Returns true when
 * this process won the claim (no sweep recorded for `today` yet); false when
 * another instance — or a previous boot of this one — already swept today.
 * The DB claim is what makes restarts and blue-green pairs safe: the
 * in-memory date alone dies with the process.
 */
async function claimWorkItemSweepDate(today: string): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO system_config (config_key, config_value, description, updated_by)
     VALUES ($1, to_jsonb($2::text), 'Internal: last completed daily work-item sweep date (America/Denver)', 'work-queue-scheduler')
     ON CONFLICT (config_key) DO UPDATE
       SET config_value = EXCLUDED.config_value,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = 'work-queue-scheduler'
       WHERE system_config.config_value <> EXCLUDED.config_value
     RETURNING config_key`,
    [SWEEP_STATE_KEY, today],
  );
  return (result.rowCount ?? 0) > 0;
}

async function schedulerTick(): Promise<void> {
  const now = new Date();
  await runDigestSweep(now);
  const hour =
    Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Denver',
        hour: 'numeric',
        hour12: false,
      }).format(now),
    ) % 24;
  const today = denverDateStamp(now);
  if (hour < WORK_ITEM_SWEEP_HOUR || lastWorkItemSweepDate === today) return;

  try {
    if (!(await claimWorkItemSweepDate(today))) {
      // A previous boot / the paired instance already swept today.
      lastWorkItemSweepDate = today;
      return;
    }
  } catch (err) {
    // Fail toward sweeping: a config-table hiccup must not silently kill the
    // daily sweep (producers are idempotent, so a rare double run is safe).
    log.error({ err }, '[sweep] daily-sweep claim failed; running anyway');
  }
  lastWorkItemSweepDate = today;
  await runWorkItemSweep(DEFAULT_SWEEP_THRESHOLDS, now);
}

/**
 * Start the scheduler: an immediate (jittered 0-2 min, so blue-green pairs
 * don't tick in lockstep) first run, then an hourly tick. Every tick runs the
 * digest sweep; the daily work-item sweep runs on the first tick at/after
 * 06:00 America/Denver, guarded by a persisted per-day claim in
 * system_config so restarts neither skip nor repeat it. Idempotent.
 */
export function startWorkQueueScheduler(): void {
  if (schedulerTimer || initialTickTimer) return;
  const jitterMs = Math.floor(Math.random() * INITIAL_TICK_MAX_JITTER_MS);
  initialTickTimer = setTimeout(() => {
    initialTickTimer = null;
    schedulerTick().catch((err) => log.error({ err }, '[sweep] initial scheduler tick failed'));
  }, jitterMs);
  initialTickTimer.unref?.();
  schedulerTimer = setInterval(() => {
    schedulerTick().catch((err) => log.error({ err }, '[sweep] scheduler tick failed'));
  }, HOUR_MS);
  schedulerTimer.unref?.();
  log.info({ initialTickInMs: jitterMs }, '[sweep] work-queue scheduler started (immediate tick + hourly)');
}

/** Stop the scheduler (tests / shutdown). */
export function stopWorkQueueScheduler(): void {
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (initialTickTimer) clearTimeout(initialTickTimer);
  schedulerTimer = null;
  initialTickTimer = null;
  lastWorkItemSweepDate = null;
}
