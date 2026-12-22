// Reads the three participant-experience switches (harness PRD P1, P2, P3;
// shared/participantExperience.ts) and answers what the browser is told.
//
// Fail-safe by construction: each switch is on only when its system_config
// row holds a literal {"enabled": true}. An absent row (migration 144 not
// applied), a malformed value, a read that fails or takes longer than
// SWITCH_READ_TIMEOUT_MS: all off, which is the participant app as it was.
// One switch failing to read does not affect the other two.
//
// Read uncached (like vendor_cut_screening_floor): the browser asks once per
// page load, and a change then applies to the next load with no cache to
// invalidate, whether it was made through the admin API or in psql.
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import {
  HONEST_ENDINGS_CONFIG_KEY,
  OPENING_CONTRACT_CONFIG_KEY,
  PERCEPTION_INDICATOR_CONFIG_KEY,
  switchValueIsOn,
  type ParticipantExperienceFlags,
} from '../../shared/participantExperience.js';

const log = createLogger('participantExperience');

/** Longest one switch read may take; a slower one is off. */
export const SWITCH_READ_TIMEOUT_MS = 1_000;

/** Is this switch on? Never throws. */
export async function participantSwitchEnabled(key: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${SWITCH_READ_TIMEOUT_MS} ms`)),
          SWITCH_READ_TIMEOUT_MS,
        );
      }),
    ]);
    const value = row?.config_value;
    const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return switchValueIsOn(parsed);
  } catch (err) {
    log.warn({ err }, `could not read ${key}; treating it as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The opening contract's text is the research study's ("part of a research
 * study", "the study team"). A clinical deployment (system_config
 * deployment_mode) has a care team and a different consent copy, so the
 * contract stays off there whatever the switch says, until it has wording of
 * its own. An unreadable deployment mode already resolves to research.
 */
async function openingContractApplies(): Promise<boolean> {
  try {
    const { resolveConsentAudience } = await import('../utils/consent.js');
    return (await resolveConsentAudience()) === 'research';
  } catch (err) {
    log.warn({ err }, 'could not resolve the deployment mode; treating the opening contract as off');
    return false;
  }
}

/** Is the opening contract (P1) on in this environment? Never throws. */
export async function openingContractEnabled(): Promise<boolean> {
  if (!(await participantSwitchEnabled(OPENING_CONTRACT_CONFIG_KEY))) return false;
  return openingContractApplies();
}

/** Are the honest end screens (P3) on in this environment? Never throws. */
export function honestEndingsEnabled(): Promise<boolean> {
  return participantSwitchEnabled(HONEST_ENDINGS_CONFIG_KEY);
}

/** What GET /api/config/participant-experience answers. Never throws. */
export async function getParticipantExperienceFlags(): Promise<ParticipantExperienceFlags> {
  const [openingContract, perceptionIndicator, honestEndings] = await Promise.all([
    openingContractEnabled(),
    participantSwitchEnabled(PERCEPTION_INDICATOR_CONFIG_KEY),
    honestEndingsEnabled(),
  ]);
  return { openingContract, perceptionIndicator, honestEndings };
}
