// The researcher redaction gate (harness PRD R3): the switch is read
// fail-safe, and the rule for who gets which view of a session.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../db/index.js', () => db);
// The outage record goes through the held writer (services/heldIntegrityEvents:
// kept in memory when the database refuses it).
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn(), flushHeldIntegrityEvents: vi.fn() }));
vi.mock('./heldIntegrityEvents.js', () => ({
  noteIntegrityEventHeld: integrity.noteIntegrityEvent,
  flushHeldIntegrityEvents: integrity.flushHeldIntegrityEvents,
}));

import {
  GATE_READ_TIMEOUT_MS,
  SESSION_STATE_MAX_AGE_MS,
  SWITCH_TTL_MS,
  configureGateCachesForTest,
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
import { RESEARCHER_REDACTION_GATE_CONFIG_KEY } from '../../shared/researcherRedactionGate.js';
import {
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
} from '../utils/safetySwitches.js';
import { STATE_UNKNOWN_MAX_MINUTES, _resetGateStateOutageForTests } from './gateStateOutage.js';

const ON = { config_value: { enabled: true } };
const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
const ON_DUTY = { onDuty: true, since: '2026-12-22T10:00:00.000Z', expiresAt: '2026-12-22T18:00:00.000Z' };
const researcher = { role: 'researcher', userId: 7 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _resetGateStateOutageForTests();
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
    // S1: a high score or event in the last minutes opens a LIVE session
    // without the flag and without duty; it never opens an ended one.
    [true, 'researcher', false, { status: 'active', crisisFlagged: false, recentHighRisk: true }, 'recent_high_risk'],
    [true, 'researcher', true, { status: 'active', crisisFlagged: false, recentHighRisk: true }, 'recent_high_risk'],
    [true, 'researcher', false, { status: 'ended', crisisFlagged: false, recentHighRisk: true }, 'gated'],
    [true, 'researcher', false, { status: 'active', crisisFlagged: true, recentHighRisk: true }, 'crisis_response'],
    [true, 'therapist', false, { status: 'active', crisisFlagged: false, recentHighRisk: true }, 'not_researcher'],
    [false, 'researcher', false, { status: 'active', crisisFlagged: false, recentHighRisk: true }, 'gate_off'],
    // S3: known to be live, not known whether it is in crisis: served as a
    // responder. Duty, when declared, is the ground instead. Not live or not
    // known to be live: unknown is not open.
    [true, 'researcher', false, { status: 'active', crisisFlagged: null, recentHighRisk: null }, 'state_unknown'],
    [true, 'researcher', false, { status: 'active', crisisFlagged: false, recentHighRisk: null }, 'state_unknown'],
    [true, 'researcher', false, { status: 'active', crisisFlagged: null, recentHighRisk: false }, 'state_unknown'],
    [true, 'researcher', true, { status: 'active', crisisFlagged: null, recentHighRisk: null }, 'on_duty'],
    [true, 'researcher', false, { status: 'ended', crisisFlagged: null, recentHighRisk: null }, 'gated'],
    [true, 'researcher', true, { status: 'ended', crisisFlagged: null, recentHighRisk: null }, 'gated'],
    [true, 'researcher', false, { status: null, crisisFlagged: null, recentHighRisk: null }, 'gated'],
    [true, 'therapist', false, { status: 'active', crisisFlagged: null, recentHighRisk: null }, 'not_researcher'],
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

  it('nothing known about the session and its state cannot be read: gated, never open', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
  });

  it('a session that does not exist is gated', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    expect((await researcherViewOfSession(researcher, 'gone')).basis).toBe('gated');
  });

  // S1: the route has the session row (active, not flagged); the recent high
  // risk is read here, because the alert can be out before the flag is in.
  it('an active unflagged session is still checked for recent high risk', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: false, recentHighRisk: true }]]),
    );
    const view = await researcherViewOfSession(researcher, 's1', { status: 'active', crisisFlagged: false });
    expect(view).toEqual({ basis: 'recent_high_risk', legacy: true });
    expect(db.getSessionGateStates).toHaveBeenCalledWith(['s1']);
  });

  it('the flag landed between the route reading the row and this read: crisis response', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: true, recentHighRisk: true }]]),
    );
    // The route's own reading of the flag is what it was served on; the
    // high-risk reading opens the session either way.
    const view = await researcherViewOfSession(researcher, 's1', { status: 'active', crisisFlagged: false });
    expect(view.legacy).toBe(true);
  });

  it('an ended unflagged session needs no further read', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    const view = await researcherViewOfSession(researcher, 's1', { status: 'ended', crisisFlagged: false });
    expect(view.basis).toBe('gated');
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  // S3, stated precisely: the session is known to be ACTIVE and whether it is
  // flagged or at high risk cannot be read -> the researcher is served.
  it('known active, crisis state unreadable: served as a responder, on a basis that says so', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const fromRow = await researcherViewOfSession(researcher, 's1', { status: 'active', crisisFlagged: false });
    expect(fromRow).toEqual({ basis: 'state_unknown', legacy: true });
    const statusOnly = await researcherViewOfSession(researcher, 's1', { status: 'active' });
    expect(statusOnly).toEqual({ basis: 'state_unknown', legacy: true });
  });

  it('known ended, crisis state unreadable: gated', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 's1', { status: 'ended' })).basis).toBe('gated');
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

// A7 / S3: what this process remembers, and what a failed read then means.
describe('the switch cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    configureGateCachesForTest(true);
  });
  afterEach(() => {
    configureGateCachesForTest(false);
    vi.useRealTimers();
  });

  // The 5-second cache this module kept is now the safety switch substrate
  // (utils/safetySwitches.ts): in the server the gate is answered from memory
  // and re-read in the background, never by the request that asks.
  it('in the server: answered from memory, never read by the caller; a change arrives with the background refresh', async () => {
    let row: unknown = { enabled: true };
    const loader = vi.fn(async () => new Map<string, unknown>([[RESEARCHER_REDACTION_GATE_CONFIG_KEY, row]]));
    _configureSafetySwitchesForTests({ loader });
    await bootSafetySwitches();
    expect(loader).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) expect(await researcherRedactionGateEnabled()).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(db.getSystemConfigByKey).not.toHaveBeenCalled();
    row = { enabled: false };
    await vi.advanceTimersByTimeAsync(SWITCH_TTL_MS + 1);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(await researcherRedactionGateEnabled()).toBe(false);
    _resetSafetySwitchesForTests();
  });

  it('in the server: read as on, then the database stops answering: it stays on for as long as that lasts', async () => {
    const loader = vi.fn(
      async () => new Map<string, unknown>([[RESEARCHER_REDACTION_GATE_CONFIG_KEY, { enabled: true }]]),
    );
    _configureSafetySwitchesForTests({ loader });
    await bootSafetySwitches();
    loader.mockRejectedValue(new Error('db down'));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await researcherRedactionGateEnabled()).toBe(true);
    _resetSafetySwitchesForTests();
  });

  it('never read, and the read fails: off', async () => {
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await researcherRedactionGateEnabled()).toBe(false);
    // The failure is not remembered: the next caller reads again.
    db.getSystemConfigByKey.mockResolvedValue(ON);
    expect(await researcherRedactionGateEnabled()).toBe(true);
  });

  it('last read as on: a failed read keeps it on, however long the failure lasts', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    expect(await researcherRedactionGateEnabled()).toBe(true);
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    for (const minutes of [1, 30, 600]) {
      vi.advanceTimersByTime(minutes * 60_000);
      expect(await researcherRedactionGateEnabled()).toBe(true);
    }
    // A failed read is not a reading: every caller after the TTL tries again.
    expect(db.getSystemConfigByKey.mock.calls.length).toBe(4);
  });

  it('last read as on: a read that hangs keeps it on after the timeout', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    expect(await researcherRedactionGateEnabled()).toBe(true);
    vi.advanceTimersByTime(SWITCH_TTL_MS + 1);
    db.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    const pending = researcherRedactionGateEnabled();
    await vi.advanceTimersByTimeAsync(GATE_READ_TIMEOUT_MS + 1);
    expect(await pending).toBe(true);
  });

  it('last read as off: a failed read keeps it off', async () => {
    db.getSystemConfigByKey.mockResolvedValue(null);
    expect(await researcherRedactionGateEnabled()).toBe(false);
    vi.advanceTimersByTime(SWITCH_TTL_MS + 1);
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await researcherRedactionGateEnabled()).toBe(false);
  });

  it('a malformed value is a reading of off, not a failure that keeps an old on', async () => {
    db.getSystemConfigByKey.mockResolvedValue(ON);
    expect(await researcherRedactionGateEnabled()).toBe(true);
    vi.advanceTimersByTime(SWITCH_TTL_MS + 1);
    db.getSystemConfigByKey.mockResolvedValue({ config_value: 'not json' });
    expect(await researcherRedactionGateEnabled()).toBe(false);
  });
});

describe('the last known state of a session', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    configureGateCachesForTest(true);
    db.getSystemConfigByKey.mockResolvedValue(ON);
  });
  afterEach(() => {
    configureGateCachesForTest(false);
    vi.useRealTimers();
  });
  const flaggedEnded = new Map([['s1', { status: 'ended', crisisFlagged: true, recentHighRisk: false }]]);

  it('a session last known as crisis-flagged stays open when its state cannot be read', async () => {
    db.getSessionGateStates.mockResolvedValue(flaggedEnded);
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('crisis_response');
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    vi.advanceTimersByTime(SESSION_STATE_MAX_AGE_MS - 1_000);
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('crisis_response');
    // The same for a list (crisis dashboard, risk history).
    const gate = await gatedSessionPredicate(researcher, ['s1', 'never-seen']);
    expect(gate.isGated('s1')).toBe(false);
    expect(gate.isGated('never-seen')).toBe(true);
  });

  it('the remembered state expires: an ended session is then gated, a live one is served as state unknown', async () => {
    db.getSessionGateStates.mockResolvedValue(flaggedEnded);
    await researcherViewOfSession(researcher, 's1');
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    vi.advanceTimersByTime(SESSION_STATE_MAX_AGE_MS + 1_000);
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
    expect((await researcherViewOfSession(researcher, 's1', { status: 'active' })).basis).toBe('state_unknown');
  });

  it('a successful read always replaces what was remembered: an unflag is seen at once', async () => {
    db.getSessionGateStates.mockResolvedValue(flaggedEnded);
    expect((await researcherViewOfSession(researcher, 's1')).legacy).toBe(true);
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'ended', crisisFlagged: false, recentHighRisk: false }]]),
    );
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
  });

  it('with the caches off (the unit suite default) nothing is remembered', async () => {
    configureGateCachesForTest(false);
    db.getSessionGateStates.mockResolvedValue(flaggedEnded);
    await researcherViewOfSession(researcher, 's1');
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 's1')).basis).toBe('gated');
  });

  it('remembered as live and calm: calm a few minutes ago says nothing about now, so a failed read serves it', async () => {
    db.getSessionGateStates.mockResolvedValue(
      new Map([
        ['live', { status: 'active', crisisFlagged: false, recentHighRisk: false }],
        ['over', { status: 'ended', crisisFlagged: false, recentHighRisk: false }],
      ]),
    );
    expect((await researcherViewOfSession(researcher, 'live')).basis).toBe('gated'); // read worked: off duty, calm
    await gatedSessionPredicate(researcher, ['live', 'over']);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await researcherViewOfSession(researcher, 'live')).basis).toBe('state_unknown');
    expect((await researcherViewOfSession(researcher, 'over')).basis).toBe('gated');
    const gate = await gatedSessionPredicate(researcher, ['live', 'over']);
    expect(gate.isGated('live')).toBe(false);
    expect(gate.isGated('over')).toBe(true);
  });
});

describe('state_unknown is bounded (services/gateStateOutage.ts)', () => {
  const active = { status: 'active' };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    db.getSystemConfigByKey.mockResolvedValue(ON);
  });
  afterEach(() => vi.useRealTimers());

  it('a researcher is served one session this way for the declared minutes, then gets the gated view', async () => {
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect(await researcherViewOfSession(researcher, 's1', active)).toEqual({ basis: 'state_unknown', legacy: true });
    vi.setSystemTime(Date.now() + STATE_UNKNOWN_MAX_MINUTES * 60_000 - 5_000);
    expect((await researcherViewOfSession(researcher, 's1', active)).basis).toBe('state_unknown');
    vi.setSystemTime(Date.now() + 10_000);
    expect(await researcherViewOfSession(researcher, 's1', active)).toEqual({ basis: 'gated', legacy: false });
    // Per researcher, per session.
    expect((await researcherViewOfSession({ role: 'researcher', userId: 8 }, 's1', active)).basis).toBe(
      'state_unknown',
    );
    expect((await researcherViewOfSession(researcher, 's2', active)).basis).toBe('state_unknown');
  });

  it('the list predicate is bounded the same way', async () => {
    db.getSessionGateStates.mockResolvedValue(
      new Map([['live', { status: 'active', crisisFlagged: false, recentHighRisk: false }]]),
    );
    configureGateCachesForTest(true);
    try {
      await gatedSessionPredicate(researcher, ['live']);
      db.getSessionGateStates.mockRejectedValue(new Error('db down'));
      expect((await gatedSessionPredicate(researcher, ['live'])).isGated('live')).toBe(false);
      vi.setSystemTime(Date.now() + SESSION_STATE_MAX_AGE_MS - 60_000);
      expect((await gatedSessionPredicate(researcher, ['live'])).isGated('live')).toBe(false);
      vi.setSystemTime(Date.now() + STATE_UNKNOWN_MAX_MINUTES * 60_000);
      expect((await gatedSessionPredicate(researcher, ['live'])).isGated('live')).toBe(true);
    } finally {
      configureGateCachesForTest(false);
    }
  });

  it('an integrity event at the FIRST such view of a session and one when the read recovers; none when no read failed', async () => {
    db.getSessionGateStates.mockResolvedValue(new Map());
    await researcherViewOfSession(researcher, 's1', active);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();

    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    await researcherViewOfSession(researcher, 's1', active);
    // Written now, while the outage is open: a process that dies before the
    // read recovers has still left the row (or holds it for the database).
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 's1',
      kind: 'gate_state_unknown_view',
      reason: 'state_read_failed',
      detail: {
        phase: 'first_view',
        surface: 'route',
        recipient_class: 'off_duty',
        max_minutes: STATE_UNKNOWN_MAX_MINUTES,
      },
    });
    await researcherViewOfSession(researcher, 's1', active);
    await researcherViewOfSession({ role: 'researcher', userId: 8 }, 's1', active);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(1);

    db.getSessionGateStates.mockResolvedValue(new Map());
    await researcherViewOfSession(researcher, 'other');
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(2);
    expect(integrity.noteIntegrityEvent).toHaveBeenLastCalledWith({
      sessionId: 's1',
      kind: 'gate_state_unknown_view',
      reason: 'state_read_failed',
      detail: expect.objectContaining({ phase: 'recovery', views: 3, max_minutes: STATE_UNKNOWN_MAX_MINUTES }),
    });
    expect(integrity.flushHeldIntegrityEvents).toHaveBeenCalled();
  });

  it('a researcher on duty, and a therapist, never use the allowance', async () => {
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    expect((await researcherViewOfSession(researcher, 's1', active)).basis).toBe('on_duty');
    expect((await researcherViewOfSession({ role: 'therapist', userId: 9 }, 's1', active)).basis).toBe(
      'not_researcher',
    );
    db.getSessionGateStates.mockResolvedValue(new Map());
    await researcherViewOfSession(researcher, 'other');
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});
