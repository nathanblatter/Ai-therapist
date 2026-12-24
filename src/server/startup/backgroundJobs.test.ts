import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const m = vi.hoisted(() => ({
  contentWipe: vi.fn(),
  dataRetention: vi.fn(),
  privateRelay: vi.fn(),
  demoCleanup: vi.fn(),
  shadowRisk: vi.fn(),
  agentsSweeper: vi.fn(),
  qualtricsSync: vi.fn(),
  embeddings: vi.fn(),
  surveyReminders: vi.fn(),
  workQueue: vi.fn(),
  messageScan: vi.fn(),
  aeDrafts: vi.fn(),
  abandoned: vi.fn(),
  pagingHealth: vi.fn(),
  harness: vi.fn(),
  weeklyDigest: vi.fn(),
  reattach: vi.fn(),
  takeOver: vi.fn(),
  handover: vi.fn(),
  stopping: vi.fn(),
  getOpenAIKey: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('../services/contentWipe.service.js', () => ({ startScheduler: m.contentWipe }));
vi.mock('../services/dataRetention.service.js', () => ({ startScheduler: m.dataRetention }));
vi.mock('../services/privateRelay.service.js', () => ({ startPrivateRelayRefresh: m.privateRelay }));
vi.mock('../services/demoCleanup.service.js', () => ({ startDemoCleanupScheduler: m.demoCleanup }));
vi.mock('../services/shadowRiskScorer.service.js', () => ({ startShadowRiskScorer: m.shadowRisk }));
vi.mock('../services/assistant.service.js', () => ({ startAgentsApiSweeper: m.agentsSweeper }));
vi.mock('../services/qualtricsSync.service.js', () => ({ startQualtricsSyncScheduler: m.qualtricsSync }));
vi.mock('../services/messageEmbedding.service.js', () => ({ startMessageEmbeddingScheduler: m.embeddings }));
vi.mock('../services/qualtricsReminders.service.js', () => ({ startSurveyReminderScheduler: m.surveyReminders }));
vi.mock('../services/workQueue.service.js', () => ({ startWorkQueueScheduler: m.workQueue }));
vi.mock('../services/messageSafety.service.js', () => ({ startMessageScanSweeper: m.messageScan }));
vi.mock('../services/adverseEventDraftSweep.service.js', () => ({ startAdverseEventDraftSweeper: m.aeDrafts }));
vi.mock('../services/sessionLifecycle.service.js', () => ({ startAbandonedSessionSweeper: m.abandoned }));
vi.mock('../services/pagingHealth.service.js', () => ({ getPagingHealth: m.pagingHealth }));
vi.mock('../services/harnessRunner.service.js', () => ({ startHarnessScheduler: m.harness }));
vi.mock('../services/weeklyDigest.service.js', () => ({ startWeeklyDigestScheduler: m.weeklyDigest }));
vi.mock('../services/sidebandManager.service.js', () => ({
  sidebandManager: { reattachActiveSessions: m.reattach, takeOverReleased: m.takeOver },
}));
vi.mock('../services/sidebandHandover.service.js', () => ({
  installSidebandHandover: m.handover,
  isHandingOver: m.stopping,
}));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: m.getOpenAIKey }));
vi.mock('../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: m.logError, debug: vi.fn() }),
}));

import { startBackgroundJobs } from './backgroundJobs.js';

/** Jobs that write to a shared database, spend money or contact a person. */
const sharedDbJobs = [m.qualtricsSync, m.embeddings, m.surveyReminders, m.workQueue, m.messageScan, m.aeDrafts];
/** Jobs every booted server starts, harness child or not. */
const alwaysJobs = [
  m.contentWipe,
  m.dataRetention,
  m.privateRelay,
  m.demoCleanup,
  m.shadowRisk,
  m.agentsSweeper,
  m.abandoned,
];

beforeEach(() => {
  vi.useFakeTimers();
  for (const fn of Object.values(m)) fn.mockReset();
  m.contentWipe.mockResolvedValue(undefined);
  m.dataRetention.mockResolvedValue(undefined);
  m.pagingHealth.mockResolvedValue(undefined);
  m.reattach.mockResolvedValue(undefined);
  m.getOpenAIKey.mockResolvedValue('test-key');
  vi.stubEnv('SOCKET_PG_ADAPTER', '');
  vi.stubEnv('EVALS_ENABLED', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('startBackgroundJobs', () => {
  it('starts every job on an ordinary server, and automatic evals stay off', async () => {
    await startBackgroundJobs();

    for (const fn of [...alwaysJobs, ...sharedDbJobs]) expect(fn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.pagingHealth).toHaveBeenCalledTimes(1);
    expect(m.harness).not.toHaveBeenCalled();
    expect(m.weeklyDigest).not.toHaveBeenCalled();
  });

  it('a harness child skips every shared-database job and the paging read', async () => {
    vi.stubEnv('SOCKET_PG_ADAPTER', 'off');
    vi.stubEnv('EVALS_ENABLED', 'true');

    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(10_000);

    for (const fn of sharedDbJobs) expect(fn).not.toHaveBeenCalled();
    expect(m.pagingHealth).not.toHaveBeenCalled();
    expect(m.harness).not.toHaveBeenCalled();
    expect(m.weeklyDigest).not.toHaveBeenCalled();
    for (const fn of alwaysJobs) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('starts the eval schedulers only where EVALS_ENABLED is true', async () => {
    vi.stubEnv('EVALS_ENABLED', 'true');

    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(0);

    expect(m.harness).toHaveBeenCalledTimes(1);
    expect(m.weeklyDigest).toHaveBeenCalledTimes(1);
  });

  it('a scheduler that fails to start is logged and does not stop the rest', async () => {
    m.contentWipe.mockRejectedValue(new Error('no table'));
    m.dataRetention.mockRejectedValue(new Error('no table'));

    await expect(startBackgroundJobs()).resolves.toBeUndefined();

    expect(m.logError).toHaveBeenCalledTimes(2);
    expect(m.workQueue).toHaveBeenCalledTimes(1);
    expect(m.abandoned).toHaveBeenCalledTimes(1);
  });

  it('re-attaches live voice sessions five seconds after start, with the OpenAI key', async () => {
    await startBackgroundJobs();
    expect(m.reattach).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(m.reattach).toHaveBeenCalledExactlyOnceWith('test-key');
  });

  it('a failed re-attach is logged, not thrown', async () => {
    m.reattach.mockRejectedValue(new Error('vendor down'));

    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(m.logError).toHaveBeenCalledTimes(1);
  });

  it('it is tried again until it has run once (Postgres up after the app), and then looks again for 5 minutes', async () => {
    m.reattach.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockRejectedValueOnce(new Error('starting up'));
    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.reattach).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.reattach).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.reattach.mock.calls).toEqual([['test-key'], ['test-key'], ['test-key']]);
    m.reattach.mockClear().mockRejectedValueOnce(new Error('down'));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // Only ever as a further look, one that failed included.
    const again = m.reattach.mock.calls;
    expect(again.length).toBeGreaterThan(140);
    expect(again.every(([, opts]) => opts?.again === true)).toBe(true);
    const n = again.length;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(m.reattach).toHaveBeenCalledTimes(n);
  });

  it('calls offered by a stopping instance are looked for every 2 s, one look at a time, through failures', async () => {
    m.takeOver.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
    await startBackgroundJobs();
    expect(m.handover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(m.takeOver.mock.calls).toEqual([['test-key'], ['test-key'], ['test-key']]);
    // Two failures in a row are reported once. (Other jobs log here too.)
    expect(m.logError.mock.calls.filter((c) => String(c[1]).includes('offered voice calls'))).toHaveLength(1);
    m.takeOver.mockReturnValueOnce(new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.takeOver).toHaveBeenCalledTimes(4);
  });

  it('an instance that is stopping, and a harness child, take none', async () => {
    m.stopping.mockReturnValue(true);
    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(60_000);
    m.stopping.mockReturnValue(false);
    vi.clearAllTimers();
    m.handover.mockClear();
    vi.stubEnv('SOCKET_PG_ADAPTER', 'off');
    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.takeOver).not.toHaveBeenCalled();
    expect(m.handover).not.toHaveBeenCalled();
  });

  it('one that never works stops after two hours', async () => {
    m.reattach.mockRejectedValue(new Error('down'));
    await startBackgroundJobs();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 60_000);
    const n = m.reattach.mock.calls.length;
    expect(n).toBeGreaterThan(100);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(m.reattach).toHaveBeenCalledTimes(n);
  });
});
