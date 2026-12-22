// The researcher redaction gate (harness PRD R3): the switch is read
// fail-safe, and the rule for who gets which view of a session.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../db/index.js', () => db);

import {
  GATE_READ_TIMEOUT_MS,
  decideResearcherView,
  endMonitoringDuty,
  gatedSessionPredicate,
  getMonitoringDutyState,
  isOnMonitoringDuty,
  loadGateContext,
  researcherRedactionGateEnabled,
  researcherViewOfSession,
  startMonitoringDuty,
} from './researcherRedactionGate.service.js';

const ON = { config_value: { enabled: true } };
const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
const ON_DUTY = { onDuty: true, since: '2026-12-22T10:00:00.000Z', expiresAt: '2026-12-22T18:00:00.000Z' };
const researcher = { role: 'researcher', userId: 7 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  db.getSystemConfigByKey.mockResolvedValue(null);
  db.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
  db.getSessionGateStates.mockResolvedValue(new Map());
  db.recordMonitoringDuty.mockResolvedValue(undefined);
});

describe('the switch', () => {
  it.each([
    ['absent row (migration 148 not applied)', null, false],
    ['the seeded row', { config_value: { enabled: false } }, false],
    ['enabled "true" (a string)', { config_value: { enabled: 'true' } }, false],
    ['enabled 1', { config_value: { enabled: 1 } }, false],
    ['a bare true', { config_value: true }, false],
    ['an array', { config_value: [{ enabled: true }] }, false],
    ['malformed JSON text', { config_value: 'not json' }, false],
    ['an empty object', { config_value: {} }, false],
    ['a JSON string holding enabled true', { config_value: '{"enabled": true}' }, true],
    ['enabled true', ON, true],
  ])('%s', async (_label, row, expected) => {
    db.getSystemConfigByKey.mockResolvedValue(row);
    expect(await researcherRedactionGateEnabled()).toBe(expected);
    expect(db.getSystemConfigByKey).toHaveBeenCalledWith('researcher_redaction_gate');
  });

  it('an unreadable row is off', async () => {
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await researcherRedactionGateEnabled()).toBe(false);
  });

  it('a read that hangs is off after the timeout', async () => {
    vi.useFakeTimers();
    db.getSystemConfigByKey.mockReturnValue(new Promise(() => {}));
    const pending = researcherRedactionGateEnabled();
    await vi.advanceTimersByTimeAsync(GATE_READ_TIMEOUT_MS + 1);
    expect(await pending).toBe(false);
  });
});

describe('the rule (decideResearcherView)', () => {
  const active = { status: 'active', crisisFlagged: false };
  const ended = { status: 'ended', crisisFlagged: false };
  const activeFlagged = { status: 'active', crisisFlagged: true };
  const endedFlagged = { status: 'ended', crisisFlagged: true };

  // gateOn, role, onDuty, session -> basis
  it.each([
    // Switch off: always the view as it was, whoever asks, whatever the state.
    [false, 'researcher', false, active, 'gate_off'],
    [false, 'researcher', false, ended, 'gate_off'],
    [false, 'researcher', true, endedFlagged, 'gate_off'],
    [false, 'therapist', false, ended, 'gate_off'],
    [false, 'researcher', false, null, 'gate_off'],
    // Switch on: other roles are not subject to it.
    [true, 'therapist', false, active, 'not_researcher'],
    [true, 'therapist', false, ended, 'not_researcher'],
    [true, 'caseworker', false, ended, 'not_researcher'],
    [true, undefined, false, ended, 'not_researcher'],
    // Switch on, researcher.
    [true, 'researcher', false, active, 'gated'], // live, not on duty: deny by default
    [true, 'researcher', true, active, 'on_duty'],
    [true, 'researcher', false, ended, 'gated'],
    [true, 'researcher', true, ended, 'gated'], // duty opens live sessions only
    [true, 'researcher', false, activeFlagged, 'crisis_response'], // responder, no duty needed
    [true, 'researcher', true, activeFlagged, 'crisis_response'],
    [true, 'researcher', false, endedFlagged, 'crisis_response'], // flagged and unresolved
    [true, 'researcher', false, null, 'gated'], // state unknown: not open
    [true, 'researcher', true, null, 'gated'],
    [true, 'researcher', true, { status: null, crisisFlagged: false }, 'gated'],
  ] as const)('gate %s, %s, on duty %s, %o -> %s', (gateOn, role, onDuty, session, basis) => {
    const d = decideResearcherView({ gateOn, role, onDuty, session });
    expect(d.basis).toBe(basis);
    expect(d.legacy).toBe(basis !== 'gated');
  });
});

describe('reading duty', () => {
  it('a read error is not on duty (deny by default), and does not throw', async () => {
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    expect(await isOnMonitoringDuty(7)).toBe(false);
  });

  it('no user id is not on duty, without a read', async () => {
    expect(await isOnMonitoringDuty(undefined)).toBe(false);
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
  });
});

describe('one request', () => {
  it('switch off: neither duty nor the session state is read', async () => {
    const ctx = await loadGateContext(researcher);
    expect(ctx).toEqual({ gateOn: false, role: 'researcher', onDuty: false, applies: false });
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gate_off');
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('switch on, a therapist: nothing more is read', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    expect((await researcherViewOfSession({ role: 'therapist', userId: 2 }, 's1')).basis).toBe('not_researcher');
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('switch on, a researcher: the session state is read when the route does not have it', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getSessionGateStates.mockResolvedValue(new Map([['s1', { status: 'ended', crisisFlagged: true }]]));
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('crisis_response');
    expect(db.getSessionGateStates).toHaveBeenCalledWith(['s1']);
  });

  it('a state the route already has is used as given', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const view = await researcherViewOfSession(researcher, 's1', { status: 'active', crisisFlagged: false });
    expect(view).toEqual({ basis: 'on_duty', legacy: true });
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('a session state that cannot be read is gated, never open', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
  });

  it('a duty read that fails still leaves a flagged session open for response', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    const flagged = await researcherViewOfSession(researcher, 's1', { status: 'active', crisisFlagged: true });
    expect(flagged.basis).toBe('crisis_response');
    const unflagged = await researcherViewOfSession(researcher, 's2', { status: 'active', crisisFlagged: false });
    expect(unflagged.basis).toBe('gated');
  });
});

describe('a list of rows from many sessions', () => {
  it('switch off: nothing is gated and nothing is read', async () => {
    const gate = await gatedSessionPredicate(researcher, ['a', 'b']);
    expect(gate.applies).toBe(false);
    expect(gate.isGated('a')).toBe(false);
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('switch on: each session by its own state; a row with no session is not gated; an unknown session is', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionGateStates.mockResolvedValue(
      new Map([
        ['ended', { status: 'ended', crisisFlagged: false }],
        ['flagged', { status: 'ended', crisisFlagged: true }],
        ['live', { status: 'active', crisisFlagged: false }],
      ]),
    );
    const gate = await gatedSessionPredicate(researcher, ['ended', 'flagged', 'live', null, 'gone']);
    expect(db.getSessionGateStates).toHaveBeenCalledWith(['ended', 'flagged', 'live', 'gone']);
    expect(gate.applies).toBe(true);
    expect(gate.isGated('ended')).toBe(true);
    expect(gate.isGated('flagged')).toBe(false);
    expect(gate.isGated('live')).toBe(false); // on duty
    expect(gate.isGated('gone')).toBe(true);
    expect(gate.isGated(null)).toBe(false); // thread-origin: outside this gate
  });

  it('switch on, states unreadable: every session is gated', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const gate = await gatedSessionPredicate(researcher, ['a']);
    expect(gate.isGated('a')).toBe(true);
  });
});

describe('declaring duty', () => {
  it('a start writes the audit row, then reports the state read back from it', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const state = await startMonitoringDuty(7, 'researcher');
    expect(db.recordMonitoringDuty).toHaveBeenCalledWith(
      7,
      'researcher',
      'monitoring_duty_start',
      expect.objectContaining({ lapses_after_hours: 8 }),
    );
    expect(state).toEqual({ gate_enabled: true, on_duty: true, since: ON_DUTY.since, expires_at: ON_DUTY.expiresAt });
  });

  it('a start that could not be recorded throws: an unrecorded declaration did not happen', async () => {
    db.recordMonitoringDuty.mockRejectedValue(new Error('insert failed'));
    await expect(startMonitoringDuty(7, 'researcher')).rejects.toThrow('insert failed');
  });

  it('an end writes its own row', async () => {
    const state = await endMonitoringDuty(7, 'researcher');
    expect(db.recordMonitoringDuty).toHaveBeenCalledWith(7, 'researcher', 'monitoring_duty_end', {});
    expect(state.on_duty).toBe(false);
  });

  it('the state says whether the gate is on at all', async () => {
    expect((await getMonitoringDutyState(7)).gate_enabled).toBe(false);
  });
});
