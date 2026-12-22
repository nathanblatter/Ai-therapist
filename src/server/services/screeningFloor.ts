// The screening floor for a vendor content cut (ai-therapist-482, with
// ai-therapist-410 option a). BEHIND A SWITCH THAT IS OFF BY DEFAULT.
//
// The gap it closes: OpenAI's voice filter also stops the ASSISTANT's own
// words, and it does so most often on the suicide-screening question itself
// ("...are you having any thoughts of killing yourself"). The participant's
// answer to that question is exactly what the cut removes. Without this rule
// a cut is never a risk signal by itself, only scored participant text is, so
// a participant scored none or low (below 50) when the assistant decided to
// screen them gets the calm hand-off (a new voice call offered, no flag) and
// the on-call is not texted unless the participant then stays silent for 3
// minutes.
//
// The rule: a CONTENT cut (never the session ceiling) whose participant risk
// reads as none is floored at MEDIUM when the cut call shows the assistant was
// screening, any of:
//   (a) an escalate_to_human call at any urgency ('ai_escalation');
//   (b) a run_risk_check step;
//   (c) a risk steer delivered to the model, or a participant turn scored at
//       or above 25 (the bottom of the 'low' band, which is also the point at
//       which the pipeline already treats the conversation as risk-bearing);
//   (d) the participant's last turn had no transcript when the filter acted
//       (sidebandManager.untranscribedTurnAtCut).
// A cut with none of these (the "wait, stop" during a breathing exercise of
// ai-therapist-349) is left exactly as it was. A peak that is already medium,
// high or unknown is never touched: high still wins, and the third-party cap
// on the wording (textHandoff.service chainRiskPeak) is applied before this
// and is unchanged.
//
// What medium means is all existing behaviour, with existing approved
// wordings: the hand-off's first message is HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE
// (no new voice call offered until the assistant's risk check clears), the
// chat starts flagged medium as a continuation, and the on-call gets one
// lowest-level text worded "VENDOR CUT, NOT a high risk score"
// (crisisPaging composeVendorCutPage). Nothing here writes wording.
//
// The evidence is read from the CUT CALL only (the voice session the vendor
// ended), not from the earlier sessions of its chain: a hand-off chat's own
// risk check is what lets a participant back into voice, and must not floor
// every later cut of the voice call started from it.
//
// The switch: system_config.vendor_cut_screening_floor = {"enabled": true}.
// Only a literal true turns it on; an absent row or a malformed value is off.
// It is answered FROM MEMORY (utils/safetySwitches.ts): no database read and
// no wait stands in front of the cut decision, and a database that cannot be
// read at the cut (which is when it is most likely to be slow) leaves the
// switch as it was last read, across a restart too. A change applies within
// SAFETY_SWITCH_REFRESH_MS. With it on, a failed EVIDENCE read floors (fails
// toward care, like every other risk read in the hand-off and paging paths).
import { createLogger } from '../utils/logger.js';
import { SAFETY_SWITCH_TIMEOUT_MS, safetySwitchOn, safetySwitchOnAsync } from '../utils/safetySwitches.js';
import { getScreeningEvidence, type ScreeningEvidence } from '../db/textHandoff.queries.js';

const log = createLogger('screeningFloor');

export const SCREENING_FLOOR_CONFIG_KEY = 'vendor_cut_screening_floor';

/** A participant turn scored at or above this counts as evidence (c). */
export const SCREENING_FLOOR_MIN_SCORE = 25;

/** Longest the evidence read may take; a slower one counts as failed. */
export const SCREENING_FLOOR_READ_TIMEOUT_MS = 2_000;

export type ScreeningEvidenceKind =
  | 'ai_escalation'
  | 'risk_check'
  | 'risk_steer'
  | 'scored_low'
  | 'untranscribed_last_turn'
  | 'evidence_unreadable';

export type ScreeningFloor =
  /** The switch is off (or unreadable): nothing changes. */
  | { enabled: false }
  /** The switch is on. `kinds` is empty when the cut call shows no
   *  screening, which leaves the cut as it was. */
  | { enabled: true; kinds: ScreeningEvidenceKind[] };

/** Kept for importers: the bound on the substrate's background read. */
export const SCREENING_FLOOR_SWITCH_TIMEOUT_MS = SAFETY_SWITCH_TIMEOUT_MS;

/** Is the floor switched on, as it is in force? Synchronous, from memory. */
export function screeningFloorOn(): boolean {
  return safetySwitchOn(SCREENING_FLOOR_CONFIG_KEY);
}

/**
 * Is the floor switched on in this environment? Never throws. Kept
 * asynchronous for its callers; it answers from memory and does not read the
 * database or wait (utils/safetySwitches.ts safetySwitchOnAsync).
 */
export function screeningFloorEnabled(): Promise<boolean> {
  return safetySwitchOnAsync(SCREENING_FLOOR_CONFIG_KEY);
}

/** The evidence kinds present, in a fixed order. Pure. */
export function screeningEvidenceKinds(
  evidence: ScreeningEvidence,
  untranscribedLastTurn: boolean | null,
): ScreeningEvidenceKind[] {
  const kinds: ScreeningEvidenceKind[] = [];
  if (evidence.aiEscalation) kinds.push('ai_escalation');
  if (evidence.riskCheck) kinds.push('risk_check');
  if (evidence.riskSteer) kinds.push('risk_steer');
  if (evidence.scoredLow) kinds.push('scored_low');
  if (untranscribedLastTurn === true) kinds.push('untranscribed_last_turn');
  return kinds;
}

/** Does this floor raise the cut? */
export function screeningFloorApplies(floor: ScreeningFloor): boolean {
  return floor.enabled && floor.kinds.length > 0;
}

/** The severity after the floor: 'none' becomes 'medium' when the floor
 *  applies; every other severity is returned unchanged. Pure. */
export function applyScreeningFloor<S extends string>(
  severity: S | 'none',
  floor: ScreeningFloor,
): S | 'none' | 'medium' {
  return severity === 'none' && screeningFloorApplies(floor) ? 'medium' : severity;
}

async function untranscribedTurnAtCut(cutSessionId: string): Promise<boolean | null> {
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    return sidebandManager.untranscribedTurnAtCut(cutSessionId);
  } catch (err) {
    log.error({ err }, `could not read the turn state at the cut of ${cutSessionId.substring(0, 12)}...`);
    return null;
  }
}

/**
 * The screening floor for a content cut of `cutSessionId`. Reads the switch
 * first and nothing else when it is off. Never throws.
 */
export async function readScreeningFloor(cutSessionId: string): Promise<ScreeningFloor> {
  if (!(await screeningFloorEnabled())) return { enabled: false };
  return { enabled: true, kinds: await readScreeningEvidenceKinds(cutSessionId) };
}

/**
 * The evidence alone, for a caller that has already read the switch as on.
 * A failed or slow read answers 'evidence_unreadable', which floors. Never
 * throws.
 */
export async function readScreeningEvidenceKinds(cutSessionId: string): Promise<ScreeningEvidenceKind[]> {
  const untranscribed = await untranscribedTurnAtCut(cutSessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evidence = await Promise.race([
      getScreeningEvidence([cutSessionId], { minScore: SCREENING_FLOOR_MIN_SCORE }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`screening evidence read timed out after ${SCREENING_FLOOR_READ_TIMEOUT_MS} ms`)),
          SCREENING_FLOOR_READ_TIMEOUT_MS,
        );
      }),
    ]);
    return screeningEvidenceKinds(evidence, untranscribed);
  } catch (err) {
    log.error(
      { err },
      `could not read the screening evidence for ${cutSessionId.substring(0, 12)}...; flooring the cut at medium`,
    );
    return [...(untranscribed === true ? (['untranscribed_last_turn'] as const) : []), 'evidence_unreadable'];
  } finally {
    clearTimeout(timer);
  }
}
