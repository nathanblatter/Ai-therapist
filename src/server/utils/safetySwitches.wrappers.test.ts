// Every reader the substrate replaced, as the SERVER runs it (harness PRD
// wave 3, item 5): the exported names other files import still exist, they
// answer what the database holds, and none of them reads the database or
// waits on it when asked. The database here counts every query; after the
// boot read the count must not move, whatever is asked, including while the
// database has stopped answering.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: db.query, connect: vi.fn(), on: vi.fn() } }));
vi.mock('./adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('./consent.js', () => ({ resolveConsentAudience: vi.fn(async () => 'research') }));

import {
  SAFETY_SWITCHES,
  SAFETY_SWITCH_REFRESH_MS,
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
} from './safetySwitches.js';
import { endSessionGuardStrict, endSessionGuardStrictOn } from './endSessionGuard.js';
import { screeningFloorEnabled, screeningFloorOn } from '../services/screeningFloor.js';
import { checkinBlockFramingEnabled, checkinPromptScreenEnabled } from '../services/inputScreen.service.js';
import { unknownTurnFloorOn, voiceMediumCrisisCardOn } from '../services/unknownTurnFloor.js';
import {
  getParticipantExperienceFlags,
  honestEndingsEnabled,
  openingContractEnabled,
  participantSwitchEnabled,
} from '../services/participantExperience.service.js';
import { researcherRedactionGateEnabled } from '../services/researcherRedactionGate.service.js';
import { ladderCompletionEnforcedOn, sidebandGapEnforcementOn } from '../services/harnessStateSwitches.js';
import { outputContentGuardOn, outputGuardShadowCallsOn } from './outputGuardSwitch.js';
import { crisisCardRedeliveryOn, _enableCardDeliveryInTests } from '../services/crisisCardDelivery.service.js';

const GATE_KEYS = SAFETY_SWITCHES.filter((s) => s.reader === 'memory' && s.field === 'enabled').map((s) => s.key);

/** Every reader, by the switch it answers for. */
const READERS: Array<[string, () => boolean | Promise<boolean>]> = [
  ['unknown_turn_floor', unknownTurnFloorOn],
  ['voice_medium_crisis_card', voiceMediumCrisisCardOn],
  ['vendor_cut_screening_floor', screeningFloorEnabled],
  ['vendor_cut_screening_floor', screeningFloorOn],
  ['end_session_crisis_guard_strict', endSessionGuardStrict],
  ['end_session_crisis_guard_strict', endSessionGuardStrictOn],
  ['checkin_prompt_screen', checkinPromptScreenEnabled],
  ['checkin_block_framing', checkinBlockFramingEnabled],
  ['opening_contract', openingContractEnabled],
  ['honest_endings', honestEndingsEnabled],
  ['perception_indicator', () => participantSwitchEnabled('perception_indicator')],
  ['video_input_prototype', () => participantSwitchEnabled('video_input_prototype')],
  ['researcher_redaction_gate', researcherRedactionGateEnabled],
  ['sideband_gap_enforcement', sidebandGapEnforcementOn],
  ['ladder_completion_enforced', ladderCompletionEnforcedOn],
  ['output_content_guard', outputContentGuardOn],
  ['output_content_guard_shadow', outputGuardShadowCallsOn],
  ['crisis_card_redelivery', crisisCardRedeliveryOn],
];

/** The database: every gate row holds `enabled`; `down` makes every query hang. */
const state = { enabled: false, down: false };
function installDatabase(): void {
  db.query.mockImplementation((sql: unknown, params?: unknown[]) => {
    if (state.down) return new Promise(() => undefined);
    if (String(sql).includes('FROM system_config') && Array.isArray(params?.[0])) {
      const keys = params[0] as string[];
      return Promise.resolve({
        rows: keys
          .filter((k) => GATE_KEYS.includes(k))
          .map((k) => ({ config_key: k, config_value: { enabled: state.enabled } })),
      });
    }
    return Promise.resolve({ rows: [] });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
  state.enabled = false;
  state.down = false;
  installDatabase();
  // Card delivery does nothing inside a Vitest run unless asked (its own
  // arrangement); asked first, because that also resets the switches.
  _enableCardDeliveryInTests(true);
  // The real loader: db/config.queries getSystemConfigValues, one query.
  _configureSafetySwitchesForTests({});
});
afterEach(() => {
  _enableCardDeliveryInTests(false);
  _resetSafetySwitchesForTests();
  vi.useRealTimers();
});

it('every gate answered from memory has a reader here', () => {
  expect([...new Set(READERS.map(([key]) => key))].sort()).toEqual([...GATE_KEYS].sort());
});

describe.each([
  ['off (as seeded: the behaviour before each switch existed)', false],
  ['on', true],
])('every switch %s', (_label, enabled) => {
  it('each reader answers what the database holds, from ONE query made at boot, and asking makes none', async () => {
    state.enabled = enabled;
    await bootSafetySwitches();
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(String(db.query.mock.calls[0][0])).toMatch(/FROM system_config WHERE config_key = ANY/);
    db.query.mockClear();
    for (let round = 0; round < 3; round++) {
      for (const [key, read] of READERS) expect(await read(), key).toBe(enabled);
    }
    expect(await getParticipantExperienceFlags()).toEqual({
      openingContract: enabled,
      perceptionIndicator: enabled,
      honestEndings: enabled,
    });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('with the database not answering at all, each reader still answers at once, with the value last read', async () => {
    state.enabled = enabled;
    await bootSafetySwitches();
    state.down = true;
    // Past several refresh attempts, each of which hangs and is abandoned.
    await vi.advanceTimersByTimeAsync(4 * SAFETY_SWITCH_REFRESH_MS);
    for (const [key, read] of READERS) {
      // No timer is advanced while the reader is asked: an answer that waited
      // on the database, or on a timeout, would never arrive.
      const answer = await Promise.race([
        Promise.resolve(read()),
        new Promise<'waited'>((resolve) => setImmediate(() => resolve('waited'))),
      ]);
      // The camera prototype is the one switch whose unknown is OFF: it
      // opens something, so it does not outlive the reads that said so.
      expect(answer, key).toBe(key === 'video_input_prototype' ? false : enabled);
    }
  });
});

it('a switch turned on in the database is in force for every reader within the refresh interval', async () => {
  await bootSafetySwitches();
  for (const [key, read] of READERS) expect(await read(), key).toBe(false);
  state.enabled = true;
  await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
  for (const [key, read] of READERS) expect(await read(), key).toBe(true);
});
