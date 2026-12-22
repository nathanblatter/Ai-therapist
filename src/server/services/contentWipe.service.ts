import { pool } from '../config/db.js';
import { notRejectedSql, redactableRowsSql, REDACTABLE_ROWS_SQL } from '../db/redactionScope.js';
import { wipeAgedThreadMessageBodies } from '../db/messagingRetention.queries.js';
import { broadcastAdminEvent } from '../utils/adminBroadcast.js';
import { withLongQueries } from '../config/dbLongQueries.js';
import { forgetTurnsBefore } from '../utils/recentTurns.js';

// Scheduler state
let wipeInterval: ReturnType<typeof setTimeout> | null = null;
let nextScheduledWipe: Date | null = null;

// Redaction-gap sweep (ai-therapist-22): a session's /end handler fires
// redactSession() as a fire-and-forget job, but a message can still be
// mid-flight (a late /logs/batch flush from the client, landing after /end
// already ran) and insert AFTER that batch job already queried "unredacted
// messages for this session". That message is then stuck with content set and
// content_redacted NULL forever — invisible until someone opens the session in
// the admin transcript view. This sweep runs independently of the wipe and
// just re-invokes the same idempotent redactSession() for any ended session
// that still has redaction gaps, so nothing needs deployment-day glue: the
// wipe query already protects unredacted content from being wiped
// (content_redacted IS NOT NULL is required), so nothing is lost while a gap
// waits for the next sweep tick.
let redactionSweepInterval: ReturnType<typeof setInterval> | null = null;
const REDACTION_SWEEP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

interface RetentionSettings {
  enabled: boolean;
  retention_hours: number;
  wipe_time: string;
  require_redaction_complete: boolean;
  last_wipe_at: string | null;
  last_wipe_count: number;
}

/**
 * Get content retention settings from database
 */
export async function getRetentionSettings(): Promise<RetentionSettings> {
  try {
    const result = await pool.query(`SELECT config_value FROM system_config WHERE config_key = 'content_retention'`);
    if (result.rows.length === 0) {
      return getDefaultSettings();
    }
    return result.rows[0].config_value as RetentionSettings;
  } catch (err) {
    console.error('Failed to fetch retention settings:', err);
    return getDefaultSettings();
  }
}

function getDefaultSettings(): RetentionSettings {
  return {
    enabled: true,
    retention_hours: 24,
    wipe_time: '03:00',
    require_redaction_complete: true,
    last_wipe_at: null,
    last_wipe_count: 0,
  };
}

/**
 * Update content retention settings
 */
export async function updateRetentionSettings(
  settings: RetentionSettings,
  updatedBy: string,
): Promise<RetentionSettings> {
  const result = await pool.query(
    `UPDATE system_config
     SET config_value = $1, updated_at = CURRENT_TIMESTAMP, updated_by = $2
     WHERE config_key = 'content_retention'
     RETURNING config_value`,
    [JSON.stringify(settings), updatedBy],
  );

  // Restart scheduler with new settings
  await startScheduler();

  return (result.rows[0]?.config_value as RetentionSettings) || settings;
}

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * The content-wipe cutoff: `retentionHours` of ELAPSED time before `nowMs`
 * (ai-therapist-374). This used to be `setHours(getHours() - retention_hours)`,
 * which counts local wall-clock hours, so in a DST time zone a 24-hour
 * retention cut 23 real hours back on the spring-forward day (content wiped an
 * hour early) and 25 on the fall-back day.
 *
 * Math.ceil rounds a fractional setting up (keeps content longer). The admin UI
 * sends whole hours, but the PUT route accepts e.g. 1.5; a wipe run with it
 * then fails at the INTEGER content_wipe_log insert before reaching this, so
 * only the read-only pending-wipe stat sees a fraction. The old setHours
 * truncated its argument toward zero, so it cut ceil(h) hours back when the
 * local hour was >= h and floor(h) otherwise; ceil is never shorter than
 * either. Outside a DST change, an integer setting gives exactly the old
 * cutoff, so the wipe never deletes more than it did before.
 */
export function retentionCutoff(retentionHours: number, nowMs: number = Date.now()): Date {
  return new Date(nowMs - Math.ceil(retentionHours) * MS_PER_HOUR);
}

/**
 * Execute content wipe operation
 * @param {string} triggeredBy - 'scheduler' or 'manual'
 * @param {string} triggeredByUser - Username if manual trigger
 * @returns {Object} Wipe result with counts
 */
export async function executeContentWipe(
  triggeredBy = 'scheduler',
  triggeredByUser: string | null = null,
): Promise<{
  success: boolean;
  wipeId: unknown;
  messagesWiped?: number | null;
  messagesSkipped?: number;
  threadBodiesWiped?: number;
  error?: string;
}> {
  // Everything — including the settings fetch and the 'running' log insert —
  // lives inside the try: this function must NEVER throw. The scheduler calls
  // it from a setTimeout, so a throw here was an unhandled rejection AND
  // skipped the reschedule, silently killing the nightly wipe until restart.
  let wipeId: unknown = null;
  try {
    const settings = await getRetentionSettings();

    // Create log entry
    const logResult = await pool.query(
      `INSERT INTO content_wipe_log (status, triggered_by, triggered_by_user, retention_hours)
       VALUES ('running', $1, $2, $3)
       RETURNING wipe_id`,
      [triggeredBy, triggeredByUser, settings.retention_hours],
    );
    wipeId = logResult.rows[0].wipe_id;

    console.log(`[ContentWipe] Starting content wipe (${triggeredBy})...`);

    // Calculate cutoff time based on retention hours (elapsed time, ai-therapist-374)
    const cutoffTime = retentionCutoff(settings.retention_hours);

    // NOTE (ai-therapist-95, IRB): this wipe only nulls messages.content. The
    // REDACTED transcript excerpts snapshotted into adverse_event_reports
    // (transcript_excerpt) are deliberately NOT swept here — filed AE reports
    // are IRB regulatory records and are exempt from the content-retention
    // wipe. They contain redacted-only text (no raw PHI), so retaining them is
    // safe; do not add adverse_event_reports to this sweep.
    //
    // Sandbox exemption (caseworker portal spec section 7 / decision 10):
    // sandbox-org transcripts are synthetic fixtures with no PHI, seeded once
    // and retained until researcher-triggered batch teardown — a wiped
    // sandbox is a broken demo. Everything owned by an is_sandbox account is
    // excluded from the wipe.
    const notSandboxClause = `
          AND NOT EXISTS (
            SELECT 1 FROM therapy_sessions sbx
            JOIN users sbxu ON sbxu.userid = sbx.user_id
            WHERE sbx.session_id = messages.session_id AND sbxu.is_sandbox
          )`;
    let wipeQuery: string;
    let queryParams: unknown[];

    if (settings.require_redaction_complete) {
      // Only wipe content where redaction is complete
      wipeQuery = `
        UPDATE messages
        SET content = NULL
        WHERE content IS NOT NULL
          AND content_redacted IS NOT NULL
          AND created_at < $1
          AND metadata->>'redaction_error' IS NULL${notSandboxClause}
        RETURNING message_id
      `;
      queryParams = [cutoffTime];
    } else {
      // Wipe all content older than retention period (use with caution!)
      wipeQuery = `
        UPDATE messages
        SET content = NULL
        WHERE content IS NOT NULL
          AND created_at < $1${notSandboxClause}
        RETURNING message_id
      `;
      queryParams = [cutoffTime];
    }

    // Execute the wipe
    // Unbatched bulk UPDATE: the long statement limit (ai-therapist-366).
    const wipeResult = await withLongQueries('content_wipe', () => pool.query(wipeQuery, queryParams));
    const messagesWiped = wipeResult.rowCount;
    // The crisis pipeline's in-memory copy of recent turns must not outlive
    // the stored text: drop the remembered turns from before the same cutoff
    // (ai-therapist-374). Memory only; the query above is unchanged.
    forgetTurnsBefore(cutoffTime.getTime());

    // Thread-message inclusion (caseworker portal spec section 10 item 8:
    // messages retain like sessions). Same cutoff clock: async thread message
    // BODIES are blanked; the row and its scan signals survive until the
    // dataRetention sweep hard-deletes them at the end of the retention
    // window. require_redaction_complete's analog here is "scan settled":
    // scan_status='pending' messages are left for the next run. Sandbox
    // threads are exempt inside the query (spec section 10 item 10).
    const threadBodiesWiped = await wipeAgedThreadMessageBodies(cutoffTime, settings.require_redaction_complete);

    // Text the output content guard withheld (output_guard_events, migration
    // 155) is raw model output with no redacted copy: it is kept no longer
    // than raw transcript content. Same cutoff; the row and its scores stay.
    // A failure here is logged and never fails the wipe above.
    try {
      const { wipeAgedWithheldOutput } = await import('../db/outputGuard.queries.js');
      const withheldWiped = await wipeAgedWithheldOutput(cutoffTime);
      if (withheldWiped > 0) console.log(`[ContentWipe] ${withheldWiped} withheld assistant output(s) wiped`);
    } catch (err) {
      console.error('[ContentWipe] Failed to wipe withheld assistant output (will retry next run):', err);
    }

    // Count skipped messages (those with content but not wiped)
    const skippedResult = await withLongQueries('content_wipe', () =>
      pool.query(
        `SELECT COUNT(*) as count FROM messages
       WHERE content IS NOT NULL
         AND created_at < $1
         AND (content_redacted IS NULL OR metadata->>'redaction_error' IS NOT NULL)`,
        [cutoffTime],
      ),
    );
    const messagesSkipped = parseInt(skippedResult.rows[0].count);

    // Update log entry
    await pool.query(
      `UPDATE content_wipe_log
       SET completed_at = CURRENT_TIMESTAMP,
           messages_wiped = $1,
           messages_skipped = $2,
           status = 'completed'
       WHERE wipe_id = $3`,
      [messagesWiped, messagesSkipped, wipeId],
    );

    // Update last wipe info in settings
    const updatedSettings: RetentionSettings = {
      ...settings,
      last_wipe_at: new Date().toISOString(),
      last_wipe_count: messagesWiped ?? 0,
    };
    await pool.query(
      `UPDATE system_config
       SET config_value = $1, updated_at = CURRENT_TIMESTAMP
       WHERE config_key = 'content_retention'`,
      [JSON.stringify(updatedSettings)],
    );

    console.log(
      `[ContentWipe] Content wipe completed: ${messagesWiped} messages wiped, ${messagesSkipped} skipped, ${threadBodiesWiped} thread message bodies wiped`,
    );

    // Notify admin dashboards. Through broadcastAdminEvent with no participant
    // linkage -> researcher room only (the old hand-rolled emit targeted a
    // room named 'admin' that no socket ever joins, so it was never delivered).
    if (global.io) {
      void broadcastAdminEvent(
        global.io,
        'content:wiped',
        {
          wipeId,
          messagesWiped,
          messagesSkipped,
          threadBodiesWiped,
          triggeredBy,
          completedAt: new Date().toISOString(),
        },
        null,
      );
    }

    return {
      success: true,
      wipeId,
      messagesWiped,
      messagesSkipped,
      threadBodiesWiped,
    };
  } catch (error: unknown) {
    console.error('Content wipe failed:', error);

    const errorMessage = error instanceof Error ? error.message : String(error);

    // Update log entry with error (best-effort: if the DB is the thing that is
    // down, this UPDATE would rethrow out of the catch and kill the scheduler).
    if (wipeId != null) {
      await pool
        .query(
          `UPDATE content_wipe_log
         SET completed_at = CURRENT_TIMESTAMP,
             status = 'failed',
             error_message = $1
         WHERE wipe_id = $2`,
          [errorMessage, wipeId],
        )
        .catch((logErr) => console.error('[ContentWipe] failed to record wipe failure:', logErr));
    }

    return {
      success: false,
      wipeId,
      error: errorMessage,
    };
  }
}

/**
 * Get wipe statistics and pending content info
 */
async function getWipeStatsUnbounded(): Promise<Record<string, unknown>> {
  const settings = await getRetentionSettings();

  // Get pending wipe count (messages that would be wiped now)
  const cutoffTime = retentionCutoff(settings.retention_hours);

  // Mirrors the wipe query's sandbox exemption so the "pending" stat never
  // counts messages the wipe will deliberately skip forever.
  const pendingResult = await pool.query(
    `SELECT COUNT(*) as count FROM messages
     WHERE content IS NOT NULL
       AND content_redacted IS NOT NULL
       AND created_at < $1
       AND metadata->>'redaction_error' IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM therapy_sessions sbx
         JOIN users sbxu ON sbxu.userid = sbx.user_id
         WHERE sbx.session_id = messages.session_id AND sbxu.is_sandbox
       )`,
    [cutoffTime],
  );

  // Get messages awaiting redaction. Scoped to the rows redaction actually
  // covers — counting machine-authored system rows here inflated the stat with
  // rows no job will ever redact.
  const awaitingRedactionResult = await pool.query(
    `SELECT COUNT(*) as count FROM messages
     WHERE content IS NOT NULL
       AND content_redacted IS NULL
       AND ${REDACTABLE_ROWS_SQL}`,
  );

  // Get messages with redaction errors
  const redactionErrorsResult = await pool.query(
    `SELECT COUNT(*) as count FROM messages
     WHERE content IS NOT NULL
       AND metadata->>'redaction_error' IS NOT NULL`,
  );

  // Get total messages with original content still present
  const totalWithContentResult = await pool.query(`SELECT COUNT(*) as count FROM messages WHERE content IS NOT NULL`);

  // Get recent wipe log
  const recentWipesResult = await pool.query(
    `SELECT * FROM content_wipe_log
     ORDER BY started_at DESC
     LIMIT 10`,
  );

  return {
    settings,
    stats: {
      pending_wipe: parseInt(pendingResult.rows[0].count),
      awaiting_redaction: parseInt(awaitingRedactionResult.rows[0].count),
      redaction_errors: parseInt(redactionErrorsResult.rows[0].count),
      total_with_content: parseInt(totalWithContentResult.rows[0].count),
    },
    recent_wipes: recentWipesResult.rows,
    next_scheduled_wipe: nextScheduledWipe?.toISOString() || null,
  };
}

/**
 * Parse time string (HH:MM) and calculate next occurrence
 */
function getNextWipeTime(wipeTimeStr: string): Date {
  const [hours, minutes] = wipeTimeStr.split(':').map(Number);
  const now = new Date();
  const next = new Date();

  next.setHours(hours, minutes, 0, 0);

  // If the time has already passed today, schedule for tomorrow
  if (next <= now) {
    next.setDate(next.getDate() + 1);
  }

  return next;
}

/**
 * Calculate milliseconds until next wipe time
 */
function getMillisecondsUntilWipe(wipeTimeStr: string): number {
  const next = getNextWipeTime(wipeTimeStr);
  return next.getTime() - Date.now();
}

/**
 * Schedule the next wipe and set up recurring schedule
 */
async function scheduleNextWipe(): Promise<void> {
  const settings = await getRetentionSettings();

  if (!settings.enabled) {
    console.log('[ContentWipe] Scheduler disabled');
    nextScheduledWipe = null;
    return;
  }

  const msUntilWipe = getMillisecondsUntilWipe(settings.wipe_time);
  nextScheduledWipe = getNextWipeTime(settings.wipe_time);

  console.log(`[ContentWipe] Next content wipe scheduled for ${nextScheduledWipe.toISOString()}`);

  // Clear any existing timeout
  if (wipeInterval) {
    clearTimeout(wipeInterval);
  }

  // Schedule the wipe. Belt-and-suspenders catch (executeContentWipe never
  // throws anymore) so a failure can neither become an unhandled rejection
  // nor skip the reschedule.
  wipeInterval = setTimeout(async () => {
    await executeContentWipe('scheduler').catch((err) => console.error('[ContentWipe] scheduled wipe failed:', err));
    // Schedule the next one
    scheduleNextWipe().catch((err) => console.error('[ContentWipe] reschedule failed:', err));
  }, msUntilWipe);
  wipeInterval.unref?.();
}

/**
 * Find ended sessions that still have a message with content set but
 * content_redacted NULL — a redaction gap (ai-therapist-22). Exported
 * separately from the sweep runner so the query logic can be unit tested
 * without mocking the redaction service.
 */
export async function findEndedSessionsWithRedactionGaps(limit = 200): Promise<string[]> {
  // Sandbox sessions are excluded belt-and-suspenders: the seeder always
  // stamps content_redacted, and the LLM redactor must never run over
  // synthetic fixture transcripts (cost + retained-forever demo data).
  const result = await pool.query<{ session_id: string }>(
    `SELECT DISTINCT ts.session_id
       FROM therapy_sessions ts
       JOIN messages m ON m.session_id = ts.session_id
       LEFT JOIN users u ON u.userid = ts.user_id
      WHERE ts.status = 'ended'
        AND m.content IS NOT NULL
        AND m.content_redacted IS NULL
        -- Shared redaction scope (db/redactionScope.ts): includes the
        -- tool_event_% rows, which are role='system' but carry verbatim
        -- participant free text and were re-queued by migration 102.
        AND ${redactableRowsSql('m')}
        -- A rejected redaction (ai-therapist-382) is not a gap to re-run on a
        -- timer: the same text would be refused again every tick. It stays
        -- unredacted, unwiped and counted as a redaction error until an
        -- explicit re-run (findInvalidRedactions.ts --re-redact).
        AND ${notRejectedSql('m')}
        AND u.is_sandbox IS NOT TRUE
      LIMIT $1`,
    [limit],
  );
  return result.rows.map((r) => r.session_id);
}

/**
 * Re-run the (idempotent) per-session batched redaction job for every ended
 * session with a gap. Safe to call repeatedly / concurrently with itself —
 * redactSession only touches rows that are still unredacted.
 */
export async function sweepRedactionGaps(): Promise<{ sweptSessions: number }> {
  const sessionIds = await findEndedSessionsWithRedactionGaps();
  if (sessionIds.length === 0) return { sweptSessions: 0 };

  console.log(`[Redaction sweep] re-running redactSession for ${sessionIds.length} ended session(s) with gaps`);
  const { redactSession } = await import('./sessionRedaction.service.js');
  for (const sessionId of sessionIds) {
    await redactSession(sessionId).catch((err) => console.error(`[Redaction sweep] failed for ${sessionId}:`, err));
  }
  return { sweptSessions: sessionIds.length };
}

/**
 * Start the content wipe scheduler
 */
export async function startScheduler(): Promise<void> {
  console.log('[ContentWipe] Starting scheduler...');
  await scheduleNextWipe();

  if (!redactionSweepInterval) {
    redactionSweepInterval = setInterval(() => {
      sweepRedactionGaps().catch((err) => console.error('[Redaction sweep] tick failed:', err));
    }, REDACTION_SWEEP_INTERVAL_MS);
    redactionSweepInterval.unref?.();
    // Run once immediately rather than waiting a full interval after boot/restart.
    sweepRedactionGaps().catch((err) => console.error('[Redaction sweep] initial run failed:', err));
  }
}

/**
 * Stop the scheduler
 */
export function stopScheduler(): void {
  if (wipeInterval) {
    clearTimeout(wipeInterval);
    wipeInterval = null;
    nextScheduledWipe = null;
  }
  if (redactionSweepInterval) {
    clearInterval(redactionSweepInterval);
    redactionSweepInterval = null;
  }
}

/**
 * Get scheduler status
 */
export function getSchedulerStatus(): { running: boolean; nextScheduledWipe: string | null } {
  return {
    running: wipeInterval !== null,
    nextScheduledWipe: nextScheduledWipe?.toISOString() || null,
  };
}

// Bulk work: these run under the long statement limit instead of the pool's
// default (config/dbLongQueries.ts, ai-therapist-366).
export const getWipeStats: typeof getWipeStatsUnbounded = (...args) =>
  withLongQueries('content_wipe_stats', () => getWipeStatsUnbounded(...args));
