// The three participant-experience switches are fail-safe: only a literal
// {"enabled": true} is on, and anything the browser cannot read is off.
import { describe, it, expect } from 'vitest';
import {
  PARTICIPANT_EXPERIENCE_CONFIG_KEYS,
  PARTICIPANT_EXPERIENCE_OFF,
  readParticipantExperienceFlags,
  switchValueIsOn,
} from './participantExperience';

describe('switchValueIsOn', () => {
  it.each([
    ['absent', undefined],
    ['null', null],
    ['the seeded row', { enabled: false }],
    ['a string "true"', { enabled: 'true' }],
    ['1', { enabled: 1 }],
    ['a bare true', true],
    ['a string', 'enabled'],
    ['an array', [true]],
    ['an empty object', {}],
  ])('%s is off', (_label, value) => {
    expect(switchValueIsOn(value)).toBe(false);
  });

  it('only a literal enabled: true is on', () => {
    expect(switchValueIsOn({ enabled: true })).toBe(true);
    expect(switchValueIsOn({ enabled: true, note: 'stage only' })).toBe(true);
  });
});

describe('readParticipantExperienceFlags', () => {
  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an error body', { error: 'Failed' }],
    ['a string', '<html>502</html>'],
    ['truthy but not true', { openingContract: 'yes', perceptionIndicator: 1, honestEndings: {} }],
  ])('%s leaves every switch off', (_label, body) => {
    expect(readParticipantExperienceFlags(body)).toEqual(PARTICIPANT_EXPERIENCE_OFF);
  });

  it('each switch is read by itself', () => {
    expect(readParticipantExperienceFlags({ honestEndings: true })).toEqual({
      openingContract: false,
      perceptionIndicator: false,
      honestEndings: true,
    });
    expect(readParticipantExperienceFlags({ openingContract: true, perceptionIndicator: true })).toEqual({
      openingContract: true,
      perceptionIndicator: true,
      honestEndings: false,
    });
  });

  it('never hands back the shared all-off object', () => {
    const flags = readParticipantExperienceFlags(null);
    expect(flags).not.toBe(PARTICIPANT_EXPERIENCE_OFF);
  });
});

describe('the config keys', () => {
  it('are the three documented in docs/system-config-keys.md', () => {
    expect([...PARTICIPANT_EXPERIENCE_CONFIG_KEYS]).toEqual([
      'opening_contract',
      'perception_indicator',
      'honest_endings',
    ]);
  });
});
