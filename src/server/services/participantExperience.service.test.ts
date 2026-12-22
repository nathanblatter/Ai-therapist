// The three participant-experience switches (harness PRD P1-P3) are read
// fail-safe: off unless the row holds a literal {"enabled": true}.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn(), resolveConsentAudience: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));
vi.mock('../utils/consent.js', () => ({ resolveConsentAudience: m.resolveConsentAudience }));

import {
  SWITCH_READ_TIMEOUT_MS,
  getParticipantExperienceFlags,
  honestEndingsEnabled,
  openingContractEnabled,
  participantSwitchEnabled,
} from './participantExperience.service.js';

const ALL_OFF = { openingContract: false, perceptionIndicator: false, honestEndings: false };
const on = { config_value: { enabled: true } };
const rows = (map: Record<string, unknown>) => (key: string) => Promise.resolve(map[key] ?? null);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  m.getSystemConfigByKey.mockResolvedValue(null);
  m.resolveConsentAudience.mockResolvedValue('research');
});

describe('one switch', () => {
  it.each([
    ['absent row (migration 144 not applied)', null, false],
    ['the seeded row', { config_value: { enabled: false } }, false],
    ['enabled "true" (a string)', { config_value: { enabled: 'true' } }, false],
    ['enabled 1', { config_value: { enabled: 1 } }, false],
    ['a bare true', { config_value: true }, false],
    ['malformed JSON text', { config_value: 'not json' }, false],
    ['an empty object', { config_value: {} }, false],
    ['a JSON string holding enabled true', { config_value: '{"enabled": true}' }, true],
    ['enabled true', { config_value: { enabled: true } }, true],
  ])('%s', async (_label, row, expected) => {
    m.getSystemConfigByKey.mockResolvedValue(row);
    expect(await participantSwitchEnabled('honest_endings')).toBe(expected);
    expect(m.getSystemConfigByKey).toHaveBeenCalledWith('honest_endings');
  });

  it('an unreadable row is off', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await participantSwitchEnabled('honest_endings')).toBe(false);
  });

  it('a read that hangs is off after the timeout, not a hung page load', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => {}));
    const pending = participantSwitchEnabled('perception_indicator');
    await vi.advanceTimersByTimeAsync(SWITCH_READ_TIMEOUT_MS + 1);
    expect(await pending).toBe(false);
  });
});

describe('what the browser is told', () => {
  it('nothing seeded: everything off', async () => {
    expect(await getParticipantExperienceFlags()).toEqual(ALL_OFF);
  });

  it('each switch is its own row', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ perception_indicator: on }));
    expect(await getParticipantExperienceFlags()).toEqual({ ...ALL_OFF, perceptionIndicator: true });
    m.getSystemConfigByKey.mockImplementation(rows({ honest_endings: on }));
    expect(await getParticipantExperienceFlags()).toEqual({ ...ALL_OFF, honestEndings: true });
    expect(await honestEndingsEnabled()).toBe(true);
    m.getSystemConfigByKey.mockImplementation(rows({ opening_contract: on }));
    expect(await getParticipantExperienceFlags()).toEqual({ ...ALL_OFF, openingContract: true });
  });

  it('one switch failing to read does not turn the others off, or on', async () => {
    m.getSystemConfigByKey.mockImplementation((key: string) =>
      key === 'honest_endings' ? Promise.reject(new Error('boom')) : Promise.resolve(on),
    );
    expect(await getParticipantExperienceFlags()).toEqual({
      openingContract: true,
      perceptionIndicator: true,
      honestEndings: false,
    });
  });

  it('the database down: everything off, and no throw', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    await expect(getParticipantExperienceFlags()).resolves.toEqual(ALL_OFF);
  });
});

describe('the opening contract is the research study\u2019s', () => {
  it('on in a research deployment', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ opening_contract: on }));
    expect(await openingContractEnabled()).toBe(true);
  });

  it('off in a clinical deployment whatever the switch says (its wording names a study)', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ opening_contract: on }));
    m.resolveConsentAudience.mockResolvedValue('clinical');
    expect(await openingContractEnabled()).toBe(false);
  });

  it('off when the deployment mode cannot be resolved', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ opening_contract: on }));
    m.resolveConsentAudience.mockRejectedValue(new Error('db down'));
    expect(await openingContractEnabled()).toBe(false);
  });

  it('switch off: the deployment mode is not even read', async () => {
    expect(await openingContractEnabled()).toBe(false);
    expect(m.resolveConsentAudience).not.toHaveBeenCalled();
  });
});
