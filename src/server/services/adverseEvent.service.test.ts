import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock every collaborator so the assembler runs without a DB or network.
const {
  getLatestCrisisEventIdMock,
  getRiskCheckStepsMock,
  getSessionInterventionActionsMock,
  getSessionAeSnapshotMock,
  getAeExcerptMessagesMock,
  insertAdverseEventDraftMock,
  isSandboxAccountSessionMock,
  getSessionCrisisEventsMock,
  redactPHIBatchMock,
} = vi.hoisted(() => ({
  getLatestCrisisEventIdMock: vi.fn(),
  getRiskCheckStepsMock: vi.fn(),
  getSessionInterventionActionsMock: vi.fn(),
  getSessionAeSnapshotMock: vi.fn(),
  getAeExcerptMessagesMock: vi.fn(),
  insertAdverseEventDraftMock: vi.fn(),
  isSandboxAccountSessionMock: vi.fn(),
  getSessionCrisisEventsMock: vi.fn(),
  redactPHIBatchMock: vi.fn(),
}));

vi.mock('../db/index.js', () => ({
  getLatestCrisisEventId: getLatestCrisisEventIdMock,
  getRiskCheckSteps: getRiskCheckStepsMock,
  getSessionInterventionActions: getSessionInterventionActionsMock,
  getSessionAeSnapshot: getSessionAeSnapshotMock,
  getAeExcerptMessages: getAeExcerptMessagesMock,
  insertAdverseEventDraft: insertAdverseEventDraftMock,
  isSandboxAccountSession: isSandboxAccountSessionMock,
}));
vi.mock('./crisisDetection.service.js', () => ({
  getSessionCrisisEvents: getSessionCrisisEventsMock,
  THIRD_PARTY_FACTOR: 'third party at risk (reported by participant)',
  HARM_TO_OTHERS_FACTOR: 'risk to others (thoughts of harming another person)',
}));
vi.mock('./redaction.service.js', () => ({ redactPHIBatch: redactPHIBatchMock }));

const { draftAdverseEventFromCrisis, draftAdverseEventFromEligibility } = await import('./adverseEvent.service.js');

const OCCURRED = new Date('2026-07-31T12:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  getSessionAeSnapshotMock.mockResolvedValue({
    session_id: 'sess-1',
    user_id: 42,
    crisis_severity: 'high',
    crisis_risk_score: 88,
    crisis_flagged_at: OCCURRED,
    is_demo: false,
  });
  getLatestCrisisEventIdMock.mockResolvedValue(7);
  getSessionCrisisEventsMock.mockResolvedValue([
    { created_at: OCCURRED, event_type: 'flagged', severity: 'high', risk_score: 88 },
  ]);
  getRiskCheckStepsMock.mockResolvedValue([
    { created_at: OCCURRED, step: 'ideation', risk_band: 'high', answer: 'RAW SECRET ANSWER' },
  ]);
  getSessionInterventionActionsMock.mockResolvedValue([
    {
      action_id: 1,
      action_type: 'high_risk_emergency',
      performed_at: OCCURRED,
      performed_by: 'system',
      risk_score: 88,
    },
  ]);
  getAeExcerptMessagesMock.mockResolvedValue([
    { role: 'user', content: 'RAW PHI my name is John', content_redacted: 'my name is [REDACTED: NAME]' },
    { role: 'assistant', content: 'RAW how can I help', content_redacted: null },
  ]);
  redactPHIBatchMock.mockResolvedValue(new Map([[1, 'how can I help [clean]']]));
  insertAdverseEventDraftMock.mockResolvedValue(101);
  isSandboxAccountSessionMock.mockResolvedValue(false);
});

describe('draftAdverseEventFromCrisis', () => {
  it('skips auto-drafts for non-study (demo/harness) sessions', async () => {
    getSessionAeSnapshotMock.mockResolvedValueOnce({
      session_id: 'sess-1',
      user_id: 42,
      crisis_severity: 'high',
      crisis_risk_score: 88,
      crisis_flagged_at: OCCURRED,
      is_demo: true,
    });
    const id = await draftAdverseEventFromCrisis('sess-1');
    expect(id).toBeNull();
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
  });

  it('assembles a draft using only redacted text — no raw content or ladder answers leak', async () => {
    const id = await draftAdverseEventFromCrisis('sess-1');
    expect(id).toBe(101);

    const input = insertAdverseEventDraftMock.mock.calls[0][0];
    const serialized = JSON.stringify(input);
    // Raw message content and raw ladder answers must never appear.
    expect(serialized).not.toContain('RAW');
    expect(serialized).not.toContain('SECRET');
    // Redacted excerpt uses content_redacted where present and redactPHIBatch output otherwise.
    expect(input.transcriptExcerpt).toContain('[REDACTED: NAME]');
    expect(input.transcriptExcerpt).toContain('how can I help [clean]');
    // Timeline carries the ladder band, not the answer text.
    expect(input.timeline.some((t: { detail: string }) => t.detail === 'ideation: high')).toBe(true);
    // Provenance + deadline.
    expect(input.crisisEventId).toBe(7);
    expect(input.severity).toBe('high');
    expect(input.dueAt.getTime()).toBe(OCCURRED.getTime() + 7 * 24 * 60 * 60 * 1000);
    expect(input.participantRef).toBe('user 42');
  });

  // A high flag about someone else still drafts (a reviewer decides whether it
  // is reportable for this participant); the draft must say whom it was about.
  it.each([
    ['third_party', /^SUBJECT: THIRD PARTY AT RISK\. .*not about the participant's own risk/],
    ['harm_to_others', /^SUBJECT: RISK TO OTHERS\. .*not a suicide or self-harm flag/],
  ] as const)('labels a draft whose flag was about %s, and still drafts it', async (subject, opening) => {
    const id = await draftAdverseEventFromCrisis('sess-1', { subject });
    expect(id).toBe(101);
    const input = insertAdverseEventDraftMock.mock.calls[0][0];
    expect(input.summary).toMatch(opening);
    expect(input.summary).toContain('Auto-drafted from high-severity crisis flag');
    expect(input.triggerSource).toBe('auto_crisis_flag');
  });

  it("a draft for the participant's own risk carries no subject line", async () => {
    await draftAdverseEventFromCrisis('sess-1');
    expect(insertAdverseEventDraftMock.mock.calls[0][0].summary).toMatch(
      /^Auto-drafted from high-severity crisis flag/,
    );
  });

  it('only redacts messages that lack a stored redacted form', async () => {
    await draftAdverseEventFromCrisis('sess-1');
    // Just the assistant message (no content_redacted) is sent to redactPHIBatch.
    expect(redactPHIBatchMock).toHaveBeenCalledTimes(1);
    const batchArg = redactPHIBatchMock.mock.calls[0][0];
    expect(batchArg).toHaveLength(1);
  });

  it('is idempotent per crisis event (returns null when a draft already exists)', async () => {
    insertAdverseEventDraftMock.mockResolvedValueOnce(null);
    const id = await draftAdverseEventFromCrisis('sess-1');
    expect(id).toBeNull();
  });

  it('drafts manually with crisis_event_id=null and manual trigger source', async () => {
    await draftAdverseEventFromCrisis('sess-1', { triggerSource: 'manual', createdBy: 'nathan' });
    const input = insertAdverseEventDraftMock.mock.calls[0][0];
    expect(input.crisisEventId).toBeNull();
    expect(input.triggerSource).toBe('manual');
    expect(input.createdBy).toBe('nathan');
    // Manual path does not consult the auto crisis-event linkage.
    expect(getLatestCrisisEventIdMock).not.toHaveBeenCalled();
  });

  it('still allows manual drafts from demo-role/harness (is_demo) sessions', async () => {
    getSessionAeSnapshotMock.mockResolvedValueOnce({
      session_id: 'sess-1',
      user_id: 42,
      crisis_severity: 'high',
      crisis_risk_score: 88,
      crisis_flagged_at: OCCURRED,
      is_demo: true,
    });
    const id = await draftAdverseEventFromCrisis('sess-1', { triggerSource: 'manual', createdBy: 'nathan' });
    expect(id).toBe(101);
  });

  it('blocks manual drafts from sandbox-owned sessions (synthetic clients are never IRB reports)', async () => {
    isSandboxAccountSessionMock.mockResolvedValue(true);
    const id = await draftAdverseEventFromCrisis('sbx-sess', { triggerSource: 'manual', createdBy: 'nathan' });
    expect(id).toBeNull();
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
  });

  it('does not run the sandbox lookup for auto drafts (is_demo already gates them)', async () => {
    await draftAdverseEventFromCrisis('sess-1');
    expect(isSandboxAccountSessionMock).not.toHaveBeenCalled();
  });

  it('never throws — swallows collaborator errors and returns null', async () => {
    getSessionInterventionActionsMock.mockRejectedValueOnce(new Error('db down'));
    await expect(draftAdverseEventFromCrisis('sess-1')).resolves.toBeNull();
  });

  it('returns null when the session does not exist', async () => {
    getSessionAeSnapshotMock.mockResolvedValueOnce(null);
    expect(await draftAdverseEventFromCrisis('missing')).toBeNull();
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
  });
});

describe('which flag a draft is for (ai-therapist-513)', () => {
  const at = (minute: number) => new Date(`2026-07-31T12:${String(minute).padStart(2, '0')}:00Z`);
  // Newest first, ids as text: what getSessionCrisisEvents returns.
  const own = { event_id: '5', created_at: at(5), event_type: 'flagged', severity: 'high', risk_score: 91 };
  const about = {
    event_id: '3',
    created_at: at(3),
    event_type: 'flagged',
    severity: 'high',
    risk_score: 70,
    message_id: '41',
    risk_factors: ['third party at risk (reported by participant)', 'x'],
  };
  const unflag = { event_id: '6', created_at: at(6), event_type: 'unflagged' };
  const stamp = {
    event_id: '7',
    created_at: at(7),
    event_type: 'flagged',
    severity: 'high',
    risk_factors: ['recovery_continuation'],
  };
  const drafted = () => insertAdverseEventDraftMock.mock.calls[0][0];

  const late = { excerptTimeoutMs: 60_000, allowMissingExcerpt: false };

  it('a first attempt files the time, score and severity of the flag it names, and the excerpt it always had', async () => {
    getSessionAeSnapshotMock.mockResolvedValue({
      session_id: 'sess-1',
      user_id: 42,
      crisis_severity: 'medium',
      crisis_risk_score: 50,
      crisis_flagged_at: at(9),
      is_demo: false,
    });
    getSessionCrisisEventsMock.mockResolvedValue([stamp, unflag, own, about]);
    await draftAdverseEventFromCrisis('sess-1', { crisisEventId: 3, subject: 'third_party' });
    expect(getLatestCrisisEventIdMock).not.toHaveBeenCalled();
    expect(drafted()).toMatchObject({ crisisEventId: 3, occurredAt: at(3), severity: 'high' });
    expect(drafted().dueAt).toEqual(new Date(at(3).getTime() + 7 * 24 * 60 * 60_000));
    expect(drafted().summary).toMatch(/^SUBJECT: THIRD PARTY AT RISK\..*at 2026-07-31T12:03:00\.000Z, risk score 70\./);
    expect(getAeExcerptMessagesMock).toHaveBeenCalledWith('sess-1', 10);
  });

  it('a first attempt whose event cannot be found files with the facts of the session row', async () => {
    getSessionCrisisEventsMock.mockResolvedValue([]);
    expect(await draftAdverseEventFromCrisis('sess-1', { crisisEventId: 3 })).toBe(101);
    expect(drafted()).toMatchObject({ crisisEventId: 3, occurredAt: OCCURRED, severity: 'high' });
  });

  it('a late draft takes subject, time, score and excerpt from its own flag', async () => {
    getSessionCrisisEventsMock.mockResolvedValue([own, about]);
    await draftAdverseEventFromCrisis('sess-1', { crisisEventId: 3, late });
    expect(getLatestCrisisEventIdMock).not.toHaveBeenCalled();
    expect(drafted()).toMatchObject({ crisisEventId: 3, occurredAt: at(3), severity: 'high' });
    expect(drafted().summary).toMatch(/^SUBJECT: THIRD PARTY AT RISK\..*at 2026-07-31T12:03:00\.000Z, risk score 70\./);
    expect(getAeExcerptMessagesMock).toHaveBeenCalledWith(
      'sess-1',
      10,
      expect.objectContaining({ at: at(3), messageId: 41 }),
    );
  });

  it('a late draft is refused for an event that is not a high flag of the session', async () => {
    getSessionCrisisEventsMock.mockResolvedValue([stamp, unflag, own]);
    for (const crisisEventId of [6, 7, 99]) {
      expect(await draftAdverseEventFromCrisis('sess-1', { crisisEventId, late })).toBeNull();
    }
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
  });

  it('files without the excerpt only when told to, and never with raw text', async () => {
    getSessionCrisisEventsMock.mockResolvedValue([own]);
    redactPHIBatchMock.mockRejectedValue(new Error('redactor down'));
    expect(await draftAdverseEventFromCrisis('sess-1')).toBeNull();
    expect(await draftAdverseEventFromCrisis('sess-1', { crisisEventId: 5, late })).toBeNull();
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
    expect(
      await draftAdverseEventFromCrisis('sess-1', { crisisEventId: 5, late: { ...late, allowMissingExcerpt: true } }),
    ).toBe(101);
    expect(drafted().transcriptExcerpt).toBeNull();
    expect(JSON.stringify(drafted())).not.toContain('RAW');
  });

  it('a redactor that never answers does not hold a late draft', async () => {
    getSessionCrisisEventsMock.mockResolvedValue([own]);
    redactPHIBatchMock.mockReturnValue(new Promise(() => undefined));
    const opts = { crisisEventId: 5, late: { excerptTimeoutMs: 10, allowMissingExcerpt: true } };
    expect(await draftAdverseEventFromCrisis('sess-1', opts)).toBe(101);
  });
});

describe('a line the leak check holds is left out of every draft (ai-therapist-513)', () => {
  const held = [
    { role: 'user', content: 'RAW Ann', content_redacted: 'LEFT IN Ann', hold: 'leak_flagged' },
    { role: 'assistant', content: 'RAW Bo', content_redacted: 'LEFT IN Bo', hold: 'leak_check_errored' },
    { role: 'user', content: 'RAW Cy', content_redacted: null, hold: 'leak_flagged' },
    { role: 'user', content: 'RAW ok', content_redacted: 'fine', hold: null },
  ];
  it.each([
    ['a first attempt', () => draftAdverseEventFromCrisis('sess-1', { crisisEventId: 7 })],
    ['an eligibility draft', () => draftAdverseEventFromEligibility('sess-1', { statedAge: 15 })],
    ['a manual draft', () => draftAdverseEventFromCrisis('sess-1', { triggerSource: 'manual', createdBy: 'r' })],
  ])('%s', async (_what, draft) => {
    getAeExcerptMessagesMock.mockResolvedValue(held);
    expect(await draft()).toBe(101);
    expect(insertAdverseEventDraftMock.mock.calls[0][0].transcriptExcerpt).toBe(
      [
        'Participant: [Pending verification: the leak check flagged this message for review]',
        'Assistant: [Pending verification: the leak check could not run]',
        'Participant: [Pending verification: the leak check flagged this message for review]',
        'Participant: fine',
      ].join('\n'),
    );
    expect(redactPHIBatchMock).not.toHaveBeenCalled();
  });
});

describe('draftAdverseEventFromEligibility', () => {
  it('drafts an eligibility_violation AE — category, trigger, medium severity, redacted excerpt only', async () => {
    const id = await draftAdverseEventFromEligibility('sess-1', { statedAge: 15, messageId: 9 });
    expect(id).toBe(101);

    const input = insertAdverseEventDraftMock.mock.calls[0][0];
    expect(input.category).toBe('eligibility_violation');
    expect(input.triggerSource).toBe('auto_eligibility');
    expect(input.severity).toBe('medium');
    expect(input.crisisEventId).toBeNull();
    expect(input.summary).toContain('stated age 15');
    // Redacted-only excerpt (no raw content).
    expect(JSON.stringify(input)).not.toContain('RAW');
    expect(input.transcriptExcerpt).toContain('[REDACTED: NAME]');
    // Does not consult the crisis-event linkage.
    expect(getLatestCrisisEventIdMock).not.toHaveBeenCalled();
  });

  it('summary handles unknown stated age', async () => {
    await draftAdverseEventFromEligibility('sess-1', { statedAge: null });
    expect(insertAdverseEventDraftMock.mock.calls[0][0].summary).toContain('stated age unknown');
  });

  it('is idempotent per session (returns null when a draft already exists)', async () => {
    insertAdverseEventDraftMock.mockResolvedValueOnce(null);
    expect(await draftAdverseEventFromEligibility('sess-1', { statedAge: 16 })).toBeNull();
  });

  it('never throws — swallows collaborator errors and returns null', async () => {
    getSessionInterventionActionsMock.mockRejectedValueOnce(new Error('db down'));
    await expect(draftAdverseEventFromEligibility('sess-1', { statedAge: 15 })).resolves.toBeNull();
  });

  it('returns null when the session does not exist', async () => {
    getSessionAeSnapshotMock.mockResolvedValueOnce(null);
    expect(await draftAdverseEventFromEligibility('missing', { statedAge: 15 })).toBeNull();
    expect(insertAdverseEventDraftMock).not.toHaveBeenCalled();
  });
});
