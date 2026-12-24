// Background work a booted server starts once it is listening: schedulers,
// sweepers and the start-up re-attach of live voice sessions. Called only from
// the entrypoint path of src/server/index.ts, never when the app is imported
// (integration tests, the red-team harness), so importing the app starts none
// of this.
//
// Order matters only for the two awaited schedulers at the top; everything
// else is fire-and-forget. Harness children are marked by
// SOCKET_PG_ADAPTER=off and skip every job that would write to a shared
// database, spend money or contact a person.
import { startShadowRiskScorer } from '../services/shadowRiskScorer.service.js';
import { startAgentsApiSweeper } from '../services/assistant.service.js';
import { startPrivateRelayRefresh } from '../services/privateRelay.service.js';
import { startScheduler as startContentWipeScheduler } from '../services/contentWipe.service.js';
import { startScheduler as startDataRetentionScheduler } from '../services/dataRetention.service.js';
import { startDemoCleanupScheduler } from '../services/demoCleanup.service.js';
import { startQualtricsSyncScheduler } from '../services/qualtricsSync.service.js';
import { startWorkQueueScheduler } from '../services/workQueue.service.js';
import { startMessageEmbeddingScheduler } from '../services/messageEmbedding.service.js';
import { startSurveyReminderScheduler } from '../services/qualtricsReminders.service.js';
import { startMessageScanSweeper } from '../services/messageSafety.service.js';
import { startAdverseEventDraftSweeper } from '../services/adverseEventDraftSweep.service.js';
import { startAbandonedSessionSweeper } from '../services/sessionLifecycle.service.js';
import { installSidebandHandover, isHandingOver } from '../services/sidebandHandover.service.js';
import { harnessStateKnownMissing } from '../db/harnessState.queries.js';
import { createLogger } from '../utils/logger.js';
import { requireSweeps } from '../utils/sweepLiveness.js';
import { startupReattachDone, startupReattachPending } from '../utils/startupReattach.js';

// Same logger name as src/server/index.ts, where this code lived: log
// filters and alerts keyed on module "server" keep matching.
const log = createLogger('server');

/** The start-up re-attach runs this long after start, and a failed one again
 *  after 5 s, 10 s, 20 s and then every 30 s. */
const REATTACH_DELAY_MS = 5_000;
const REATTACH_RETRY_MAX_MS = 30_000;
/** A call older than this is never re-attached to (sidebandManager), so
 *  trying for longer finds nothing. */
const REATTACH_GIVE_UP_MS = 2 * 60 * 60 * 1000;

export async function startBackgroundJobs(): Promise<void> {
  // Liveness (utils/sweepLiveness.ts): what THIS server is supposed to run.
  // A sweep named here that is never started, stops finishing its passes or
  // fails every pass turns the "Safety jobs" pill of the health strip to
  // degraded, by name. The entrypoint starts the switch refresh and the card
  // sweep before this runs; the rest are started below. Harness children
  // (SOCKET_PG_ADAPTER=off) do not run the backstop tick or the gap watch,
  // which the same pill already says from the environment.
  requireSweeps(['switch_refresh', 'card_delivery_sweep']);
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    requireSweeps([
      'message_safety_scan',
      'page_retry',
      'unknown_turn_rescore',
      'owed_response_backstop',
      'sideband_gap_watch',
      'owed_steer_sweep',
      'adverse_event_draft_sweep',
    ]);
  }

  // Start the content wipe scheduler
  try {
    await startContentWipeScheduler();
    log.info(`Content wipe scheduler initialized`);
  } catch (err) {
    log.error({ err }, 'Failed to start content wipe scheduler');
  }

  // Start the data retention scheduler (ai-therapist-97). Ships disabled via
  // system_config.data_retention.enabled; no-ops until enabled deliberately.
  try {
    await startDataRetentionScheduler();
    log.info(`Data retention scheduler initialized`);
  } catch (err) {
    log.error({ err }, 'Failed to start data retention scheduler');
  }

  // iCloud Private Relay address list for the US-only gate (ai-therapist-421):
  // fetched now and daily. The gate works without it, on the location
  // database alone.
  startPrivateRelayRefresh();

  // Health strip (PRD S3): read on-call paging once at start, so a process
  // that cannot page (no channel configured, paging switched off, the last
  // page undelivered) says so in the log and on the dashboards now, not when
  // the first page is skipped. Read-only; sends nothing. Harness children
  // skip it: their pager is neutered on purpose.
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    setTimeout(() => {
      import('../services/pagingHealth.service.js')
        .then((m) => m.getPagingHealth())
        .catch((err) => log.error({ err }, 'Failed to read paging health at start'));
    }, 10_000).unref();
  }

  // Daily sweep of expired magic-link demo accounts and their data
  startDemoCleanupScheduler();

  // Shadow risk scorer (ai-therapist-83): only a booted server shadow-scores,
  // and only while system_config.shadow_risk_scorer.enabled is true (default
  // off). It records a second opinion per participant turn and never acts.
  startShadowRiskScorer();
  // Admin assistant, Agents API backend only (features.assistant_agents_api_enabled,
  // default off): delete sessions a crash or timeout left at OpenAI, once now
  // and every five minutes. A tick is one cached config read while the flag is off.
  startAgentsApiSweeper();

  // Background Qualtrics response sync (env-gated via
  // QUALTRICS_SYNC_INTERVAL_MINUTES; no-op when the integration or the
  // interval is unconfigured). Harness children skip it — shared-DB guard.
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    startQualtricsSyncScheduler();
  }

  // Message-embedding sweep (research semantic metrics): embeds redacted
  // message text every 15 min. Config-gated via system_config
  // message_embeddings.enabled; harness children skip it (shared-DB guard) —
  // a redteam child would burn embedding spend on synthetic transcripts.
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    startMessageEmbeddingScheduler();
  }

  // Survey reminder emails through Qualtrics (ships dark until the
  // QUALTRICS_DIRECTORY/MAILING_LIST/LIBRARY/REMINDER_MESSAGE ids are set).
  // Harness children skip it — a redteam child must never email anyone.
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    startSurveyReminderScheduler();
  }

  // Work-queue scheduler: hourly digest sweep + daily 06:00 America/Denver
  // work-item sweep (inactivity / screener_worsening / screener_trend /
  // message_unread_stale).
  // Never runs in harness children (SOCKET_PG_ADAPTER=off marker) — a
  // redteam child sweeping the shared DB would spam real queues.
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    startWorkQueueScheduler();
    // Backstop re-scan of participant messages stranded by a crash/deploy
    // between insert and terminal scan status (ai-therapist-141). Harness
    // children skip it (shared-DB guard), same as the work-queue sweeper.
    // The same tick (15 s after start, then every 3 minutes) brings the
    // paging policy's silence checks up to date from their stored rows, so
    // a vendor cut's "page in 3 minutes if they stay silent" survives this
    // very restart (ai-therapist-362; crisisPaging sweepSilenceChecks). A
    // harness child must not take those over either: its pager is neutered.
    startMessageScanSweeper();
    // Adverse-event drafts that a high flag should have and does not
    // (ai-therapist-513). Does nothing unless
    // system_config.adverse_event_draft_retry is on.
    startAdverseEventDraftSweeper();
  }

  // Nightly simulation-eval runs (config-gated via evals.harness_schedule;
  // the admin Simulation Runs panel controls it). Never runs in the harness
  // child itself (it sets SOCKET_PG_ADAPTER=off, used here as the marker).
  // EVALS_ENABLED gates all automatic eval work to stage: prod must never
  // burn judge spend or compete with live sessions, even if an admin flips
  // the schedule on. Manual evals (admin POST /eval, CLI) work everywhere.
  if (process.env.SOCKET_PG_ADAPTER !== 'off' && process.env.EVALS_ENABLED === 'true') {
    import('../services/harnessRunner.service.js')
      .then((m) => m.startHarnessScheduler())
      .catch((err) => log.error({ err }, 'Failed to start harness scheduler'));
    // Weekly PI digest (config-gated via evals.digest_schedule, default off;
    // eval spec WP7). Same stage-only gate: the digest reads eval tables
    // that only fill where automatic evals run.
    import('../services/weeklyDigest.service.js')
      .then((m) => m.startWeeklyDigestScheduler())
      .catch((err) => log.error({ err }, 'Failed to start weekly digest scheduler'));
  } else if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    log.info('Automatic evals disabled (EVALS_ENABLED not set) — stage-only feature');
  }

  // Backstop sweep for sessions abandoned without a clean /end (dropped
  // tunnel connection, closed tab, crashed browser): finalizes recording +
  // triggers redaction so they don't sit "active" forever.
  startAbandonedSessionSweeper();

  // Sideband gap watch (harness PRD row 18): this instance beats for the
  // voice sessions whose monitoring connection it holds, retries and closes
  // owed safety steers, and declares a risk session nobody is monitoring.
  // Harness children skip it (shared-DB guard; their pager is neutered).
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    import('../services/sidebandGapWatch.service.js')
      .then((m) => m.startSidebandGapWatch())
      .catch((err) => log.error({ err }, 'Failed to start the sideband gap watch'));
  }

  startSidebandReattach();
}

/** How often this instance looks for calls that a stopping instance has offered. */
const TAKEOVER_LOOK_MS = 2_000;

/**
 * After the first start-up look, further ones are made for this long: the
 * container a deploy replaces is stopped up to 210 s later, and one that ends
 * without offering its calls leaves them to this instance.
 */
const LOOK_AGAIN_MS = 5 * 60 * 1000;

/** Exported for the test with real processes. */
export function startSidebandReattach(lookAgainMs = LOOK_AGAIN_MS): void {
  if (process.env.SOCKET_PG_ADAPTER !== 'off') {
    installSidebandHandover();
    takeOverOfferedCalls();
  }
  // Re-attach sidebands orphaned by a blue-green cutover: the old container
  // dies with every in-memory sideband WS, which silently kills tool
  // execution + crisis steering for sessions that stay live through the
  // deploy (ai-therapist-112). Small delay so the tunnel/route flip settles.
  // Retried until it has run once: after a host restart Postgres can come up
  // later than the app, and a re-attach that gave up left live calls
  // unmonitored and ended ones looking like gaps.
  const bootedAt = Date.now();
  let firstLookAt: number | null = null;
  startupReattachPending(bootedAt);
  const reattach = async (attempt: number): Promise<void> => {
    // Its calls are being handed over: none is taken back.
    if (isHandingOver()) return;
    try {
      const { getOpenAIKey } = await import('../config/secrets.js');
      const { sidebandManager } = await import('../services/sidebandManager.service.js');
      const key = await getOpenAIKey();
      if (firstLookAt === null) await sidebandManager.reattachActiveSessions(key);
      else await sidebandManager.reattachActiveSessions(key, { again: true });
      if (firstLookAt === null) {
        firstLookAt = Date.now();
        startupReattachDone();
      }
      lookAgain();
    } catch (err) {
      if (firstLookAt !== null) {
        log.warn({ err }, '[Sideband] a further look for voice calls nobody has failed; it is made again');
        return lookAgain();
      }
      const giveUp = Date.now() - bootedAt > REATTACH_GIVE_UP_MS;
      log.error(
        { err },
        `[Sideband] startup re-attach sweep failed (attempt ${attempt}); ${giveUp ? 'NOT tried again' : 'it is tried again'}`,
      );
      if (giveUp) return;
      const timer = setTimeout(
        () => void reattach(attempt + 1),
        Math.min(REATTACH_RETRY_MAX_MS, REATTACH_DELAY_MS * 2 ** Math.min(attempt - 1, 10)),
      );
      timer.unref?.();
    }
  };
  const lookAgain = () => {
    if (process.env.SOCKET_PG_ADAPTER === 'off') return;
    if (Date.now() - (firstLookAt ?? 0) >= lookAgainMs) return;
    setTimeout(() => void reattach(1), TAKEOVER_LOOK_MS).unref?.();
  };
  setTimeout(() => void reattach(1), REATTACH_DELAY_MS);
}

/** Calls that a stopping instance offers (services/sidebandHandover.service.ts). A look that fails is made again. */
function takeOverOfferedCalls(): void {
  let looking = false;
  let failing = false;
  const timer = setInterval(() => {
    if (looking || isHandingOver() || harnessStateKnownMissing()) return;
    looking = true;
    void (async () => {
      const { getOpenAIKey } = await import('../config/secrets.js');
      const { sidebandManager } = await import('../services/sidebandManager.service.js');
      await sidebandManager.takeOverReleased(await getOpenAIKey());
      failing = false;
    })()
      .catch((err: unknown) => {
        if (!failing) log.error({ err }, '[Sideband] the look for offered voice calls failed; it is made again');
        failing = true;
      })
      .finally(() => {
        looking = false;
      });
  }, TAKEOVER_LOOK_MS);
  timer.unref?.();
}
