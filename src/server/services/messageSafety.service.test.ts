// messageSafety.service tests (caseworker portal, messaging slice): sandbox
// short-circuit, clear/low results, medium/high flag path (crisis event ->
// scan update -> work item -> notifications -> broadcast -> page on high),
// and fail-soft behavior (scan_failed, never throws).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbMocks = vi.hoisted(() => ({
  listThreadMessages: vi.fn(),
  updateThreadMessageScan: vi.fn(),
  recordCrisisEvent: vi.fn(),
  claimStaleScanMessages: vi.fn(),
  getThreadById: vi.fn(),
}));
vi.mock('../db/index.js', () => dbMocks);

// Integration slice: work item + care-team notifications + email policy all
// flow through workQueue.service.enqueueWorkItem (single choke point).
const { enqueueWorkItemMock } = vi.hoisted(() => ({ enqueueWorkItemMock: vi.fn() }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: enqueueWorkItemMock }));

const { poolQueryMock } = vi.hoisted(() => ({ poolQueryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: poolQueryMock } }));

const { analyzeStandaloneRiskMock } = vi.hoisted(() => ({ analyzeStandaloneRiskMock: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({
  analyzeStandaloneRisk: analyzeStandaloneRiskMock,
}));

const { sendCrisisAlertMock } = vi.hoisted(() => ({ sendCrisisAlertMock: vi.fn() }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: sendCrisisAlertMock }));

const { broadcastAdminEventMock } = vi.hoisted(() => ({ broadcastAdminEventMock: vi.fn() }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEvent: broadcastAdminEventMock }));

const { sweepSilenceChecksMock } = vi.hoisted(() => ({ sweepSilenceChecksMock: vi.fn() }));
vi.mock('./crisisPaging.service.js', () => ({ sweepSilenceChecks: sweepSilenceChecksMock }));

import {
  scanThreadMessage,
  sweepStaleScans,
  runSafetyBackstopPass,
  startMessageScanSweeper,
  userRoom,
} from './messageSafety.service.js';
import type { MessageThreadRow, ThreadMessageRow } from '../db/messaging.queries.js';

function thread(overrides: Partial<MessageThreadRow> = {}): MessageThreadRow {
  return {
    thread_id: 5,
    org_id: 1,
    client_id: 42,
    clinician_id: 9,
    clinician_role: 'caseworker',
    status: 'active',
    frozen_at: null,
    frozen_reason: null,
    is_sandbox: false,
    created_at: '2026-08-27T00:00:00Z',
    last_message_at: null,
    ...overrides,
  };
}

function message(overrides: Partial<ThreadMessageRow> = {}): ThreadMessageRow {
  return {
    message_id: 101,
    thread_id: 5,
    sender_id: 42,
    sender_role: 'participant',
    body: 'hello',
    created_at: '2026-08-27T00:00:01Z',
    risk_score: null,
    risk_severity: null,
    scan_status: 'pending',
    crisis_event_id: null,
    ...overrides,
  };
}

const emitMock = vi.fn();
const toMock = vi.fn(() => ({ emit: emitMock }));

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.listThreadMessages.mockResolvedValue([]);
  dbMocks.updateThreadMessageScan.mockResolvedValue(undefined);
  dbMocks.recordCrisisEvent.mockResolvedValue(900);
  dbMocks.claimStaleScanMessages.mockResolvedValue([]);
  dbMocks.getThreadById.mockResolvedValue(thread());
  enqueueWorkItemMock.mockResolvedValue({ item_id: 77 });
  poolQueryMock.mockResolvedValue({ rows: [{ event_id: 900 }] });
  sendCrisisAlertMock.mockResolvedValue(undefined);
  broadcastAdminEventMock.mockResolvedValue(undefined);
  // @ts-expect-error minimal socket.io stand-in
  global.io = { to: toMock };
});

describe('userRoom', () => {
  it('formats the per-user messaging room name', () => {
    expect(userRoom(42)).toBe('user:42');
  });
});

describe('scanThreadMessage', () => {
  it('short-circuits sandbox threads to not_applicable without analyzing', async () => {
    await scanThreadMessage(message(), thread({ is_sandbox: true }));
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, { scanStatus: 'not_applicable' });
    expect(analyzeStandaloneRiskMock).not.toHaveBeenCalled();
    expect(dbMocks.recordCrisisEvent).not.toHaveBeenCalled();
    expect(enqueueWorkItemMock).not.toHaveBeenCalled();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
    // Participant still gets the scanned echo (flagged: false).
    expect(toMock).toHaveBeenCalledWith('user:42');
    expect(emitMock).toHaveBeenCalledWith('messaging:message-scanned', {
      threadId: 5,
      messageId: 101,
      flagged: false,
    });
  });

  it('marks a no-risk message clear with no crisis machinery', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 0,
      severity: 'none',
      factors: [],
      method: 'keyword_only',
    });
    await scanThreadMessage(message(), thread());
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'clear',
      riskScore: 0,
      riskSeverity: null,
    });
    expect(dbMocks.recordCrisisEvent).not.toHaveBeenCalled();
    expect(enqueueWorkItemMock).not.toHaveBeenCalled();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
  });

  it('records low severity on the message but does not flag', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 20,
      severity: 'low',
      factors: ['hopelessness'],
      method: 'llm_assessed',
    });
    await scanThreadMessage(message(), thread());
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'clear',
      riskScore: 20,
      riskSeverity: 'low',
    });
    expect(dbMocks.recordCrisisEvent).not.toHaveBeenCalled();
  });

  it('medium severity: crisis event + flagged scan + warning work item + notifications, no page', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 55,
      severity: 'medium',
      factors: ['passive ideation'],
      method: 'llm_assessed',
    });
    await scanThreadMessage(message(), thread());

    // Crisis event write: origin='thread_message', session_id absent — via
    // the single writer, db/crisis.queries recordCrisisEvent.
    expect(dbMocks.recordCrisisEvent).toHaveBeenCalledWith({
      origin: 'thread_message',
      threadMessageId: 101,
      clientUserId: 42,
      eventType: 'flagged',
      severity: 'medium',
      riskScore: 55,
      triggeredBy: 'system',
      triggerMethod: 'auto',
      riskFactors: ['passive ideation'],
      notes: 'Message risk score: 55 - Factors: passive ideation',
    });

    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'flagged',
      riskScore: 55,
      riskSeverity: 'medium',
      crisisEventId: 900,
    });

    // Single choke point: enqueueWorkItem owns the care-team notifications
    // and email policy; its payload must never carry the message body.
    expect(enqueueWorkItemMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 1,
        clientId: 42,
        itemType: 'message_crisis',
        severity: 'warning',
        sourceTable: 'thread_messages',
        sourceId: '101',
      }),
    );
    expect(JSON.stringify(enqueueWorkItemMock.mock.calls[0][0])).not.toContain('hello');

    // Summary-tier broadcast, keyed on the client, body-free.
    expect(broadcastAdminEventMock).toHaveBeenCalledWith(
      global.io,
      'message:crisis-detected',
      expect.objectContaining({ clientId: 42, threadId: 5, messageId: 101, severity: 'medium' }),
      42,
      'summary',
    );
    expect(JSON.stringify(broadcastAdminEventMock.mock.calls[0][2])).not.toContain('hello');

    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith('messaging:message-scanned', {
      threadId: 5,
      messageId: 101,
      flagged: true,
    });
  });

  it('high severity: urgent work item and pages the on-call without PHI', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 85,
      severity: 'high',
      factors: ['active ideation'],
      method: 'llm_assessed',
    });
    await scanThreadMessage(message({ body: 'secret content' }), thread());
    expect(enqueueWorkItemMock).toHaveBeenCalledWith(expect.objectContaining({ severity: 'urgent' }));
    expect(JSON.stringify(enqueueWorkItemMock.mock.calls[0][0])).not.toContain('secret content');
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
    const pageText = sendCrisisAlertMock.mock.calls[0][0] as string;
    expect(pageText).toContain('85');
    expect(pageText).not.toContain('secret content');
  });

  it('excludes the scanned message itself from the LLM history lines', async () => {
    dbMocks.listThreadMessages.mockResolvedValue([
      message({ message_id: 100, body: 'earlier turn', sender_role: 'caseworker' }),
      message({ message_id: 101, body: 'current turn' }),
    ]);
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 0,
      severity: 'none',
      factors: [],
      method: 'keyword_only',
    });
    await scanThreadMessage(message({ message_id: 101, body: 'current turn' }), thread());
    expect(analyzeStandaloneRiskMock).toHaveBeenCalledWith('current turn', [
      { role: 'assistant', content: 'earlier turn' },
    ]);
  });

  it('marks scan_failed (guarded against clobbering a flag) and swallows the error when analysis throws', async () => {
    analyzeStandaloneRiskMock.mockRejectedValue(new Error('LLM exploded'));
    await expect(scanThreadMessage(message(), thread())).resolves.toBeUndefined();
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'scan_failed',
      onlyIfNotFlagged: true,
    });
    expect(enqueueWorkItemMock).not.toHaveBeenCalled();
  });

  it('a queue failure (enqueueWorkItem -> null) does not stop the page', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 85,
      severity: 'high',
      factors: [],
      method: 'keyword_fallback',
    });
    // enqueueWorkItem never throws; internal failures surface as null.
    enqueueWorkItemMock.mockResolvedValueOnce(null);
    await scanThreadMessage(message(), thread());
    expect(sendCrisisAlertMock).toHaveBeenCalled();
  });

  // ai-therapist-141 #1: the on-call page must fire BEFORE any DB write, so a
  // persistence failure can never suppress the alert.
  it('pages the on-call BEFORE writing the crisis event (life-safety ordering)', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 90,
      severity: 'high',
      factors: ['active ideation'],
      method: 'llm_assessed',
    });
    await scanThreadMessage(message(), thread());
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
    expect(dbMocks.recordCrisisEvent).toHaveBeenCalledTimes(1);
    expect(sendCrisisAlertMock.mock.invocationCallOrder[0]).toBeLessThan(
      dbMocks.recordCrisisEvent.mock.invocationCallOrder[0],
    );
  });

  // ai-therapist-141 #1: even if persisting the crisis event throws, the page
  // has already gone out, and the row is marked scan_failed (guarded) for retry.
  it('still pages when the crisis-event write throws, then marks scan_failed', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 88,
      severity: 'high',
      factors: [],
      method: 'llm_assessed',
    });
    dbMocks.recordCrisisEvent.mockRejectedValueOnce(new Error('pg down'));
    await scanThreadMessage(message(), thread());
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'scan_failed',
      onlyIfNotFlagged: true,
    });
  });

  // ai-therapist-141: a re-scan of an already-recorded message must not
  // duplicate the page or the crisis event.
  it('re-scan of an already-recorded high message does not duplicate page or event', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 90,
      severity: 'high',
      factors: ['active ideation'],
      method: 'llm_assessed',
    });
    await scanThreadMessage(message({ crisis_event_id: 555, scan_status: 'scan_failed' }), thread());
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
    expect(dbMocks.recordCrisisEvent).not.toHaveBeenCalled();
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'flagged',
      riskScore: 90,
      riskSeverity: 'high',
      crisisEventId: 555,
    });
  });

  // ai-therapist-142: an indeterminate verdict (LLM down, no keyword floor)
  // must NOT be recorded as clear — leave it scan_failed for the sweeper.
  it('indeterminate verdict is marked scan_failed, never clear', async () => {
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 0,
      severity: 'none',
      factors: [],
      method: 'llm_unavailable',
      indeterminate: true,
    });
    await scanThreadMessage(message(), thread());
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(101, {
      scanStatus: 'scan_failed',
      onlyIfNotFlagged: true,
    });
    expect(dbMocks.updateThreadMessageScan).not.toHaveBeenCalledWith(
      101,
      expect.objectContaining({ scanStatus: 'clear' }),
    );
    expect(dbMocks.recordCrisisEvent).not.toHaveBeenCalled();
  });
});

// ai-therapist-141 #2: the sweeper re-scans messages stranded by a crash/deploy.
describe('sweepStaleScans', () => {
  it('re-scans each claimed stale message against its thread', async () => {
    dbMocks.claimStaleScanMessages.mockResolvedValueOnce([message({ message_id: 201, thread_id: 5 })]);
    analyzeStandaloneRiskMock.mockResolvedValue({
      riskScore: 0,
      severity: 'none',
      factors: [],
      method: 'llm_assessed',
    });
    const count = await sweepStaleScans();
    expect(count).toBe(1);
    expect(dbMocks.getThreadById).toHaveBeenCalledWith(5);
    expect(analyzeStandaloneRiskMock).toHaveBeenCalled();
  });

  it('marks a claimed message whose thread is gone as not_applicable (stops re-sweeping)', async () => {
    dbMocks.claimStaleScanMessages.mockResolvedValueOnce([message({ message_id: 202, thread_id: 99 })]);
    dbMocks.getThreadById.mockResolvedValueOnce(null);
    await sweepStaleScans();
    expect(dbMocks.updateThreadMessageScan).toHaveBeenCalledWith(202, { scanStatus: 'not_applicable' });
    expect(analyzeStandaloneRiskMock).not.toHaveBeenCalled();
  });

  it('never throws when the claim query fails', async () => {
    dbMocks.claimStaleScanMessages.mockRejectedValueOnce(new Error('db down'));
    await expect(sweepStaleScans()).resolves.toBe(0);
  });
});

// ai-therapist-362: the same tick also brings the paging policy's silence
// checks up to date, so a check owed by a stored row survives a restart.
describe('the safety backstop tick', () => {
  beforeEach(() => {
    sweepSilenceChecksMock.mockReset().mockResolvedValue({ ran: 0, armed: 0, expired: 0 });
    dbMocks.claimStaleScanMessages.mockReset().mockResolvedValue([]);
  });

  it('one pass runs the stale-scan sweep and the silence-check sweep', async () => {
    await runSafetyBackstopPass();
    expect(dbMocks.claimStaleScanMessages).toHaveBeenCalledTimes(1);
    expect(sweepSilenceChecksMock).toHaveBeenCalledTimes(1);
  });

  it('a failing scan sweep does not cost the silence checks their pass, and the reverse', async () => {
    dbMocks.claimStaleScanMessages.mockRejectedValueOnce(new Error('db down'));
    await runSafetyBackstopPass();
    expect(sweepSilenceChecksMock).toHaveBeenCalledTimes(1);

    sweepSilenceChecksMock.mockRejectedValueOnce(new Error('boom'));
    await expect(runSafetyBackstopPass()).resolves.toBeUndefined();
  });

  it('runs shortly after startup and then on every tick', async () => {
    vi.useFakeTimers();
    try {
      startMessageScanSweeper();
      startMessageScanSweeper(); // idempotent
      expect(sweepSilenceChecksMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sweepSilenceChecksMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(sweepSilenceChecksMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Third audit 4(c): the scan tick reports its own passes (utils/sweepLiveness.ts).
describe('the message-safety scan reports its liveness', () => {
  it('a pass whose claim query fails is a failed pass; one that can read is a good one', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('message_safety_scan', 180_000);
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) {
      dbMocks.claimStaleScanMessages.mockRejectedValueOnce(new Error('db down'));
      await sweepStaleScans();
    }
    expect(live.sweepReading('message_safety_scan')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    dbMocks.claimStaleScanMessages.mockResolvedValueOnce([]);
    await sweepStaleScans();
    expect(live.sweepReading('message_safety_scan')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('message_safety_scan').lastOkAt).not.toBeNull();
    live._resetSweepLivenessForTests();
  });
});
