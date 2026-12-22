// The researcher redaction gate on session audio (harness audit row 14): with
// the gate on, a researcher is served a recording only when the transcript
// route would serve them that session raw now; every refusal is audited.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Readable } from 'node:stream';

const { logDataAccessMock, getSessionRecordingMock, getParticipantRecordingMock, headObjectMock, getObjectStreamMock } =
  vi.hoisted(() => ({
    logDataAccessMock: vi.fn(),
    getSessionRecordingMock: vi.fn(),
    getParticipantRecordingMock: vi.fn(),
    headObjectMock: vi.fn(),
    getObjectStreamMock: vi.fn(),
  }));

vi.mock('../../db/index.js', () => ({
  logDataAccess: logDataAccessMock,
  // The rest of the barrel is irrelevant to this route; proxies keep the
  // module importable without enumerating every export.
  getSessionWithUser: vi.fn(),
  getAdminSessionMessages: vi.fn(),
  listSessions: vi.fn(),
  getActiveSessions: vi.fn(),
  updateSessionStatus: vi.fn(),
  insertMessagesBatch: vi.fn(),
  getSessionCostSummary: vi.fn(),
  getSessionFeedback: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getRedactionStatus: vi.fn(),
  getSessionMessages: vi.fn(),
  endSession: vi.fn(),
  getUserSessions: vi.fn(),
  getSessionConfig: vi.fn(),
  getSessionCheckin: vi.fn(),
}));
vi.mock('../../db/recording.queries.js', () => ({ getSessionRecording: getSessionRecordingMock }));
vi.mock('../../db/acousticFeatures.queries.js', () => ({
  getParticipantRecordingForSession: getParticipantRecordingMock,
}));
vi.mock('../../config/objectStorage.js', () => ({ headObject: headObjectMock, getObjectStream: getObjectStreamMock }));
vi.mock('../../middleware/auth.js', () => ({
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFullContent: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../middleware/caseload.js', () => ({
  requireSessionClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireMessageClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  careTeamScopeId: () => null,
}));
const gate = vi.hoisted(() => ({ researcherViewOfSession: vi.fn() }));
vi.mock('../../services/researcherRedactionGate.service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  researcherViewOfSession: gate.researcherViewOfSession,
}));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: async () => 1 }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn() }));
vi.mock('../../services/sessionName.service.js', () => ({ generateSessionNameAsync: vi.fn() }));

import adminSessionsRoutes from './sessions.routes.js';

let role = 'researcher';
function makeApp() {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: 7, userRole: role } as unknown as typeof req.session;
    next();
  });
  app.use(adminSessionsRoutes());
  return app;
}

const WAV = Buffer.from('RIFF....WAVEfmt ');
const audits = () => logDataAccessMock.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.clearAllMocks();
  role = 'researcher';
  getSessionRecordingMock.mockResolvedValue({
    status: 'ready',
    objectKey: 'sessions/s1/recording.wav',
    durationMs: 1000,
    sizeBytes: WAV.length,
  });
  getParticipantRecordingMock.mockResolvedValue({
    status: 'ready',
    objectKey: 'sessions/s1/participant.wav',
    sampleRate: 24000,
  });
  headObjectMock.mockResolvedValue({ contentLength: WAV.length, contentType: 'audio/wav' });
  getObjectStreamMock.mockImplementation(async () => ({ body: Readable.from([WAV]) }));
});

describe('gate off, or not a researcher: the recording routes are as they were', () => {
  it.each([
    ['gate off', 'researcher', { basis: 'gate_off', legacy: true }],
    ['a therapist', 'therapist', { basis: 'not_researcher', legacy: true }],
  ])('%s: served, audited without a gate ground', async (_label, asRole, view) => {
    role = asRole;
    gate.researcherViewOfSession.mockResolvedValue(view);
    const res = await request(makeApp()).get('/admin/api/sessions/s1/recording?download=1');
    expect(res.status).toBe(200);
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ action: 'recording_download', sessionId: 's1' });
    expect(audits()[0].detail).not.toHaveProperty('gate');

    const info = await request(makeApp()).get('/admin/api/sessions/s1/recording-info');
    expect(info.body.available).toBe(true);
  });
});

describe('gate on, a researcher', () => {
  it.each([['gated']])('%s: no audio, 403, and the refusal is audited', async (basis) => {
    gate.researcherViewOfSession.mockResolvedValue({ basis, legacy: false });
    for (const path of ['recording', 'recording?download=1', 'recording?track=participant']) {
      const res = await request(makeApp()).get(`/admin/api/sessions/s1/${path}`);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: 'Recording withheld', gate: basis });
    }
    expect(getObjectStreamMock).not.toHaveBeenCalled();
    expect(headObjectMock).not.toHaveBeenCalled();
    expect(getSessionRecordingMock).not.toHaveBeenCalled();
    expect(audits().map((a) => a.action)).toEqual(['recording_withheld', 'recording_withheld', 'recording_withheld']);
    expect(audits()[2]).toMatchObject({ accessedBy: 7, role: 'researcher', sessionId: 's1' });
    expect(audits()[2].detail).toEqual({ track: 'participant', gate: basis });
    expect(gate.researcherViewOfSession).toHaveBeenCalledWith({ role: 'researcher', userId: 7 }, 's1');
  });

  it('gated: recording-info says withheld and does not say whether a recording exists', async () => {
    gate.researcherViewOfSession.mockResolvedValue({ basis: 'gated', legacy: false });
    const info = await request(makeApp()).get('/admin/api/sessions/s1/recording-info');
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ available: false, status: 'withheld' });
    expect(info.body).not.toHaveProperty('url');
    expect(getSessionRecordingMock).not.toHaveBeenCalled();
  });

  it.each([['crisis_response'], ['on_duty'], ['state_unknown']])(
    '%s: served, and the audit row carries the ground',
    async (basis) => {
      gate.researcherViewOfSession.mockResolvedValue({ basis, legacy: true });
      const res = await request(makeApp()).get('/admin/api/sessions/s1/recording');
      expect(res.status).toBe(200);
      expect(audits()).toHaveLength(1);
      expect(audits()[0]).toMatchObject({ action: 'recording_stream', sessionId: 's1' });
      expect(audits()[0].detail).toMatchObject({ gate: basis });
    },
  );

  it('the gate decision cannot be made (it throws): no audio', async () => {
    gate.researcherViewOfSession.mockRejectedValue(new Error('db down'));
    const res = await request(makeApp()).get('/admin/api/sessions/s1/recording');
    expect(res.status).toBe(500);
    expect(getObjectStreamMock).not.toHaveBeenCalled();
  });
});
