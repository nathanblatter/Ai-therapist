// Reads the three participant-experience switches (harness PRD P1, P2, P3;
// shared/participantExperience.ts) and answers what the browser is told.
//
// Each switch is on only when its system_config row holds a literal
// {"enabled": true}; an absent row (migration 144 not applied) or a malformed
// value is off, which is the participant app as it was.
//
// Answered from memory (utils/safetySwitches.ts): the browser's page load
// does not wait on a switch read, and a database that cannot be read leaves
// each switch as it was last read, so an outage does not change what a
// participant sees part-way through a study. (video_input_prototype, which
// services/videoPrototype.service reads through participantSwitchEnabled, is
// declared the other way round there: anything but a recent read of ON is
// off.) A change applies within SAFETY_SWITCH_REFRESH_MS, whether it was made
// through the admin API or in psql.
import { createLogger } from '../utils/logger.js';
import { SAFETY_SWITCH_TIMEOUT_MS, safetySwitchOnAsync } from '../utils/safetySwitches.js';
import {
  HONEST_ENDINGS_CONFIG_KEY,
  OPENING_CONTRACT_CONFIG_KEY,
  PERCEPTION_INDICATOR_CONFIG_KEY,
  type ParticipantExperienceFlags,
} from '../../shared/participantExperience.js';

const log = createLogger('participantExperience');

/** Kept for importers: the bound on the substrate's background read. */
export const SWITCH_READ_TIMEOUT_MS = SAFETY_SWITCH_TIMEOUT_MS;

/** Is this switch on, as it is in force? Never throws; answered from memory. */
export function participantSwitchEnabled(key: string): Promise<boolean> {
  return safetySwitchOnAsync(key);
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
