// Redaction-verification routes: corrections and approvals are stamped with
// the reviewing researcher's session userId (accountability, 091), and every
// surface is organization-scoped (ai-therapist-272): the queue/count queries
// take the caller's org, the by-id writes 404 a message whose session owner
// is in another org, anonymous sessions are irb-study custody.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getRandomRedactedMessages: vi.fn(),
  countLeakCheckBacklog: vi.fn(),
  updateRedactedContent: vi.fn(),
  approveRedaction: vi.fn(),
  // Caseload middleware (requireMessageClientAccess) + org resolution.
  getMessageOwner: vi.fn(),
  isAssigned: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getCareNoteById: vi.fn(),
  getEscalationById: vi.fn(),
  getOrganizationIdForUser: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  // The researcher redaction gate (switch and duty) and the access audit.
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  logDataAccess: vi.fn(),
}));
vi.mock('../../db/index.js', () => dbMocks);

import redactionRoutes from './redaction.routes.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 2;

function appAs(role: string, userId = 7, orgId = IRB_ORG) {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => {
    req.session.userId = userId;
    req.session.userRole = role;
    req.session.orgId = orgId;
    next();
  });
  app.use(redactionRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getRandomRedactedMessages.mockResolvedValue([{ message_id: 42 }]);
  dbMocks.countLeakCheckBacklog.mockResolvedValue({ flaggedUnreviewed: 1, erroredUnreviewed: 3 });
  dbMocks.updateRedactedContent.mockResolvedValue(true);
  dbMocks.approveRedaction.mockResolvedValue('recorded');
  dbMocks.getMessageOwner.mockResolvedValue({ session_id: 's1', user_id: 9, owner_organization_id: IRB_ORG });
  dbMocks.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  dbMocks.getSystemConfigByKey.mockResolvedValue(null);
  dbMocks.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
  dbMocks.logDataAccess.mockResolvedValue(undefined);
});

describe('GET /redact/api/messages', () => {
  it('hands the caller org to the queue and the backlog counts; errored checks are counted apart from flagged (288)', async () => {
    const res = await request(appAs('researcher', 7, PRACTICE_ORG)).get('/redact/api/messages');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ messages: [{ message_id: 42 }], flagged_unreviewed: 1, errored_unreviewed: 3 });
    expect(dbMocks.getRandomRedactedMessages).toHaveBeenCalledWith(PRACTICE_ORG);
    expect(dbMocks.countLeakCheckBacklog).toHaveBeenCalledWith(PRACTICE_ORG);
  });

  it('is researcher-only', async () => {
    expect((await request(appAs('therapist')).get('/redact/api/messages')).status).toBe(403);
    expect(dbMocks.getRandomRedactedMessages).not.toHaveBeenCalled();
  });

  // Harness audit row 14 (vii): the review queue under the redaction gate.
  it('switch off: one argument to the query, no duty read, no audit row (what it was)', async () => {
    await request(appAs('researcher')).get('/redact/api/messages');
    expect(dbMocks.getRandomRedactedMessages.mock.calls).toEqual([[IRB_ORG]]);
    expect(dbMocks.getMonitoringDuty).not.toHaveBeenCalled();
    expect(dbMocks.logDataAccess).not.toHaveBeenCalled();
  });

  describe('switch on', () => {
    beforeEach(() => dbMocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } }));

    it('not on duty: rows of a session that is still LIVE are left out, and the read is audited with what was shown', async () => {
      dbMocks.getRandomRedactedMessages.mockResolvedValue([{ message_id: 42 }, { message_id: 43 }]);
      const res = await request(appAs('researcher')).get('/redact/api/messages');
      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([{ message_id: 42 }, { message_id: 43 }]);
      expect(dbMocks.getRandomRedactedMessages.mock.calls).toEqual([[IRB_ORG, { excludeActiveSessions: true }]]);
      expect(dbMocks.logDataAccess).toHaveBeenCalledWith({
        accessedBy: 7,
        role: 'researcher',
        action: 'redaction_review_view',
        detail: { gate: 'review_queue', live_sessions_excluded: true, message_ids: ['42', '43'] },
      });
    });

    it('on safety-monitoring duty: the whole queue, audited as on duty', async () => {
      dbMocks.getMonitoringDuty.mockResolvedValue({ onDuty: true, since: 'a', expiresAt: 'b' });
      await request(appAs('researcher')).get('/redact/api/messages');
      expect(dbMocks.getRandomRedactedMessages.mock.calls).toEqual([[IRB_ORG]]);
      expect(dbMocks.logDataAccess).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'redaction_review_view',
          detail: { gate: 'on_duty', live_sessions_excluded: false, message_ids: ['42'] },
        }),
      );
    });

    it('the backlog counts are not narrowed: what waits for review is still counted', async () => {
      const res = await request(appAs('researcher')).get('/redact/api/messages');
      expect(res.body).toMatchObject({ flagged_unreviewed: 1, errored_unreviewed: 3 });
      expect(dbMocks.countLeakCheckBacklog).toHaveBeenCalledWith(IRB_ORG);
    });
  });
});

describe('PUT /redact/api/messages/:id', () => {
  it('passes the reviewing researcher userId to updateRedactedContent', async () => {
    const res = await request(appAs('researcher', 7))
      .put('/redact/api/messages/42')
      .send({ content_redacted: '[REDACTED]' });
    expect(res.status).toBe(200);
    expect(dbMocks.getMessageOwner).toHaveBeenCalledWith(42);
    expect(dbMocks.updateRedactedContent).toHaveBeenCalledWith('42', '[REDACTED]', 7);
  });

  it('404s a researcher when the message session owner is in another org (no write)', async () => {
    dbMocks.getMessageOwner.mockResolvedValue({ session_id: 's1', user_id: 9, owner_organization_id: IRB_ORG });
    const res = await request(appAs('researcher', 7, PRACTICE_ORG))
      .put('/redact/api/messages/42')
      .send({ content_redacted: 'x' });
    expect(res.status).toBe(404);
    expect(dbMocks.updateRedactedContent).not.toHaveBeenCalled();
  });

  it('anonymous-session message: only the irb-study org may correct it', async () => {
    dbMocks.getMessageOwner.mockResolvedValue({ session_id: 's1', user_id: null, owner_organization_id: null });
    expect(
      (
        await request(appAs('researcher', 7, PRACTICE_ORG))
          .put('/redact/api/messages/42')
          .send({ content_redacted: 'x' })
      ).status,
    ).toBe(404);
    expect(dbMocks.updateRedactedContent).not.toHaveBeenCalled();
    expect(
      (
        await request(appAs('researcher', 7, IRB_ORG))
          .put('/redact/api/messages/42')
          .send({ content_redacted: 'x' })
      ).status,
    ).toBe(200);
  });

  it('404s when the message does not exist', async () => {
    dbMocks.getMessageOwner.mockResolvedValue(null);
    const res = await request(appAs('researcher')).put('/redact/api/messages/999').send({ content_redacted: 'x' });
    expect(res.status).toBe(404);
    expect(dbMocks.updateRedactedContent).not.toHaveBeenCalled();
  });

  it('404s when the message vanishes between the owner check and the write', async () => {
    dbMocks.updateRedactedContent.mockResolvedValue(false);
    const res = await request(appAs('researcher')).put('/redact/api/messages/999').send({ content_redacted: 'x' });
    expect(res.status).toBe(404);
  });

  it('is researcher-only', async () => {
    const res = await request(appAs('therapist')).put('/redact/api/messages/42').send({ content_redacted: 'x' });
    expect(res.status).toBe(403);
    expect(dbMocks.updateRedactedContent).not.toHaveBeenCalled();
  });
});

const SHOWN = { redacted_sha256: 'c'.repeat(64) };

describe('POST /redact/api/messages/:id/approve', () => {
  it('records a no-change approval stamped with the reviewer', async () => {
    const res = await request(appAs('researcher', 9)).post('/redact/api/messages/42/approve').send(SHOWN);
    expect(res.status).toBe(200);
    expect(dbMocks.approveRedaction).toHaveBeenCalledWith('42', 9, SHOWN.redacted_sha256);
  });

  it('404s when the message does not exist', async () => {
    dbMocks.getMessageOwner.mockResolvedValue(null);
    const res = await request(appAs('researcher')).post('/redact/api/messages/999/approve').send(SHOWN);
    expect(res.status).toBe(404);
    expect(dbMocks.approveRedaction).not.toHaveBeenCalled();
  });

  it('404s a researcher approving a message owned outside their org; anonymous is irb-study only', async () => {
    dbMocks.getMessageOwner.mockResolvedValue({ session_id: 's1', user_id: 9, owner_organization_id: PRACTICE_ORG });
    expect(
      (
        await request(appAs('researcher', 7, IRB_ORG))
          .post('/redact/api/messages/42/approve')
          .send(SHOWN)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(appAs('researcher', 7, PRACTICE_ORG))
          .post('/redact/api/messages/42/approve')
          .send(SHOWN)
      ).status,
    ).toBe(200);
    dbMocks.getMessageOwner.mockResolvedValue({ session_id: 's1', user_id: null, owner_organization_id: null });
    expect(
      (
        await request(appAs('researcher', 7, PRACTICE_ORG))
          .post('/redact/api/messages/42/approve')
          .send(SHOWN)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(appAs('researcher', 7, IRB_ORG))
          .post('/redact/api/messages/42/approve')
          .send(SHOWN)
      ).status,
    ).toBe(200);
    expect(dbMocks.approveRedaction).toHaveBeenCalledTimes(2);
  });

  // Harness PRD R3 review, A5: the approval is bound to the text shown.
  it('needs the fingerprint of the text that was shown', async () => {
    for (const body of [{}, { redacted_sha256: 'nope' }, { redacted_sha256: 12 }]) {
      const res = await request(appAs('researcher', 9)).post('/redact/api/messages/42/approve').send(body);
      expect(res.status).toBe(400);
    }
    expect(dbMocks.approveRedaction).not.toHaveBeenCalled();
  });

  it('409s when the text changed after it was shown, or there is no redacted text', async () => {
    dbMocks.approveRedaction.mockResolvedValueOnce('text_changed');
    const changed = await request(appAs('researcher', 9)).post('/redact/api/messages/42/approve').send(SHOWN);
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('text_changed');
    dbMocks.approveRedaction.mockResolvedValueOnce('not_redacted');
    const empty = await request(appAs('researcher', 9)).post('/redact/api/messages/42/approve').send(SHOWN);
    expect(empty.status).toBe(409);
    expect(empty.body.code).toBe('not_redacted');
    dbMocks.approveRedaction.mockResolvedValueOnce('not_found');
    expect((await request(appAs('researcher', 9)).post('/redact/api/messages/42/approve').send(SHOWN)).status).toBe(
      404,
    );
  });

  it('is researcher-only', async () => {
    const res = await request(appAs('caseworker')).post('/redact/api/messages/42/approve').send(SHOWN);
    expect(res.status).toBe(403);
    expect(dbMocks.approveRedaction).not.toHaveBeenCalled();
  });
});
