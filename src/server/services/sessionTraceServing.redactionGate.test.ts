// services/sessionTraceServing.ts under the researcher redaction gate
// (harness PRD R3): each of the five serving functions applies the gate on
// its own, whether or not the caller hands it the decision made for the
// whole trace. So a future caller that uses one of them directly cannot
// serve a gated researcher raw-derived text by leaving an argument out.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
const messages = vi.hoisted(() => ({ getAdminSessionMessages: vi.fn() }));
vi.mock('../db/index.js', () => db);
vi.mock('../db/adminSessions.queries.js', () => messages);

import {
  loadTraceGate,
  serveCrisisEvents,
  serveInterventionActions,
  serveRiskCheckSteps,
  serveRiskRows,
  serveTranscript,
} from './sessionTraceServing.js';

const researcher = { role: 'researcher', userId: 7 };
const therapist = { role: 'therapist', userId: 8 };
const caseworker = { role: 'caseworker', userId: 9 };
const MARK = (fields: string[]) => ({ fields, reason: 'raw_derived_not_redacted' });

const events = [
  { event_id: 1, session_id: 'ended', severity: 'high', notes: 'Dana', risk_factors: ['Dana'] },
  { event_id: 2, session_id: 'flagged', severity: 'high', notes: 'Dana', risk_factors: ['Dana'] },
];
const STATES = new Map([
  ['ended', { status: 'ended', crisisFlagged: false, recentHighRisk: false }],
  ['flagged', { status: 'ended', crisisFlagged: true, recentHighRisk: false }],
]);

beforeEach(() => {
  vi.clearAllMocks();
  db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
  db.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
  db.getSessionGateStates.mockImplementation(
    async (ids: string[]) => new Map(ids.filter((id) => STATES.has(id)).map((id) => [id, STATES.get(id)!])),
  );
  messages.getAdminSessionMessages.mockResolvedValue([]);
});

describe('the four record functions, called without a gate', () => {
  it('scrub the rows of a gated session and leave the rows of a session open for response', async () => {
    const out = await serveCrisisEvents(researcher, events);
    expect(out[0]).toEqual({
      event_id: 1,
      session_id: 'ended',
      severity: 'high',
      redaction_withheld: MARK(['notes', 'risk_factors']),
    });
    expect(out[1]).toEqual(events[1]);
  });

  it('each withholds its own free text', async () => {
    const risk = await serveRiskRows(researcher, [
      { history_id: 1, session_id: 'ended', risk_score: 80, score_factors: { method: 'llm', llm_reasoning: 'Dana' } },
    ]);
    expect(JSON.stringify(risk)).not.toContain('Dana');
    expect(risk[0].score_factors).toEqual({ method: 'llm' });
    const actions = await serveInterventionActions(researcher, [
      { action_id: 1, session_id: 'ended', action_type: 'x', notes: 'Dana', action_details: { a: 'Dana' } },
    ]);
    expect(JSON.stringify(actions)).not.toContain('Dana');
    const steps = await serveRiskCheckSteps(researcher, [
      { check_step_id: 1, session_id: 'ended', step: 'plan', risk_band: 'high', answer: 'Dana knows' },
    ]);
    expect(JSON.stringify(steps)).not.toContain('Dana');
    expect(steps[0].redaction_withheld).toEqual(MARK(['answer']));
  });

  it('a session whose state is not found is gated; a row with no session is left alone', async () => {
    const out = await serveCrisisEvents(researcher, [
      { event_id: 3, session_id: 'gone', notes: 'Dana' },
      { event_id: 4, session_id: null, notes: 'thread-origin' },
    ]);
    expect(out[0].notes).toBeUndefined();
    expect(out[1].notes).toBe('thread-origin');
  });

  it('switch off, and a therapist with it on: the rows as given, and no state read for the therapist', async () => {
    expect(await serveCrisisEvents(therapist, events)).toBe(events);
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
    db.getSystemConfigByKey.mockResolvedValue(null);
    expect(await serveCrisisEvents(researcher, events)).toBe(events);
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('the summary tier keeps its own, stricter projection', async () => {
    const out = await serveCrisisEvents(caseworker, events);
    expect(JSON.stringify(out)).not.toContain('Dana');
    expect(JSON.stringify(out)).not.toContain('redaction_withheld');
  });
});

describe('serveTranscript, called without a gate', () => {
  it('a gated session is read verified-only; a flagged one as before; the ground is reported', async () => {
    const gated = await serveTranscript(researcher, { session_id: 'ended', status: 'ended', crisis_flagged: false });
    expect(messages.getAdminSessionMessages).toHaveBeenLastCalledWith('ended', 'content_redacted', {
      verifiedOnly: true,
    });
    expect(gated).toMatchObject({ contentColumn: 'content_redacted', gateBasis: 'gated' });
    const flagged = await serveTranscript(researcher, { session_id: 'flagged', status: 'ended', crisis_flagged: true });
    expect(messages.getAdminSessionMessages).toHaveBeenLastCalledWith('flagged', 'content_redacted');
    expect(flagged.gateBasis).toBe('crisis_response');
  });

  it('a session row without the flag column has its state read', async () => {
    const out = await serveTranscript(researcher, { session_id: 'flagged', status: 'ended' });
    expect(db.getSessionGateStates).toHaveBeenCalledWith(['flagged']);
    expect(out.gateBasis).toBe('crisis_response');
  });

  it('switch off: the two-argument read and no ground', async () => {
    db.getSystemConfigByKey.mockResolvedValue(null);
    const out = await serveTranscript(researcher, { session_id: 'ended', status: 'ended' });
    expect(messages.getAdminSessionMessages.mock.calls).toEqual([['ended', 'content_redacted']]);
    expect(out).toEqual({ contentColumn: 'content_redacted', messages: [] });
  });
});

describe('loadTraceGate', () => {
  it('decides each session once; a session it was not given is gated', async () => {
    const gate = await loadTraceGate(researcher, [
      { session_id: 'ended', status: 'ended', crisis_flagged: false },
      { session_id: 'flagged', status: 'ended', crisis_flagged: true },
    ]);
    expect(gate.applies).toBe(true);
    expect(gate.isGated('ended')).toBe(true);
    expect(gate.isGated('flagged')).toBe(false);
    expect(gate.isGated('other')).toBe(true);
    expect(gate.isGated(null)).toBe(false);
    expect(gate.basisOf('flagged')).toBe('crisis_response');
    // Both states were on the session rows: nothing more was read.
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });
});
