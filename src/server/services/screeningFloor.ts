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
//       (sidebandManager.untranscribedTurnAtCut in the process that saw the
//       cut; the stored vendor_cut_evidence row everywhere else);
//   (e) THE CUT ITSELF (2026-12-22, audit row 25; services/vendorCutEvidence.ts
//       states the rule): the vendor's content filter acting is a risk signal
//       with nothing else known ('vendor_safety_cut'), and so is a cut whose
//       reason the app does not recognise or has no stored record of
//       ('cut_reason_unknown': unknown is treated as a safety cut). A close
//       the vendor names as a hang-up, a network drop or the session ceiling
//       is not a cut and never reaches this rule.
// Before (e), a cut with none of (a) to (d) (the "wait, stop" during a
// breathing exercise of ai-therapist-349) was left as it was: calm hand-off,
// voice return offered, no page until the 3-minute silence check. With the
// switch on it is now medium like any other content cut: the filter acted and
// the app does not know on what. (a) to (d) still say WHY in the record; (e)
// is what makes the floor hold when none of them can be shown, including on
// an instance that never saw the call. A peak that is already medium,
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
// Only a literal true turns it on; an absent row, a malformed value or a
// failed read is off (the behaviour before this rule). Read uncached on each
// content cut, which is rare, so a change applies to the next cut. With it on,
// a failed EVIDENCE read floors (fails toward care, like every other risk read
// in the hand-off and paging paths).
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { getScreeningEvidence, type ScreeningEvidence } from '../db/textHandoff.queries.js';
import { readStoredVendorCut, vendorCutIsRiskSignal, type VendorCutClass } from './vendorCutEvidence.js';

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
  | 'evidence_unreadable'
  /** (e) the vendor's safety filter cut the call. */
  | 'vendor_safety_cut'
  /** (e) the cut's reason is not recognised, or this instance has no stored
   *  record of the cut: treated as a safety cut. */
  | 'cut_reason_unknown';

export type ScreeningFloor =
  /** The switch is off (or unreadable): nothing changes. */
  | { enabled: false }
  /** The switch is on. `kinds` is empty when the cut call shows no
   *  screening, which leaves the cut as it was. */
  | { enabled: true; kinds: ScreeningEvidenceKind[] };

/** Longest the switch read may take. It sits in front of the hand-off on
 *  every content cut whose risk reads as none, switch on or off, so a slow
 *  database must not hold the participant up: slower is off. */
export const SCREENING_FLOOR_SWITCH_TIMEOUT_MS = 1_000;

/** Is the floor switched on in this environment? Never throws. */
export async function screeningFloorEnabled(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(SCREENING_FLOOR_CONFIG_KEY),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${SCREENING_FLOOR_SWITCH_TIMEOUT_MS} ms`)),
          SCREENING_FLOOR_SWITCH_TIMEOUT_MS,
        );
      }),
    ]);
    const value = row?.config_value;
    const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } catch (err) {
    log.warn({ err }, `could not read ${SCREENING_FLOOR_CONFIG_KEY}; treating the screening floor as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The evidence kinds present, in a fixed order. Pure. */
export function screeningEvidenceKinds(
  evidence: ScreeningEvidence,
  untranscribedLastTurn: boolean | null,
  /** The class of the cut, for kind (e). Omitted (the red-team harness, which
   *  reads kinds (a) to (c) only): no kind is added for the cut itself. */
  cutClass?: VendorCutClass,
): ScreeningEvidenceKind[] {
  const kinds: ScreeningEvidenceKind[] = [];
  if (evidence.aiEscalation) kinds.push('ai_escalation');
  if (evidence.riskCheck) kinds.push('risk_check');
  if (evidence.riskSteer) kinds.push('risk_steer');
  if (evidence.scoredLow) kinds.push('scored_low');
  if (untranscribedLastTurn === true) kinds.push('untranscribed_last_turn');
  const cut = cutClass === undefined ? null : cutSignalKind(cutClass);
  if (cut) kinds.push(cut);
  return kinds;
}

/** Kind (e) for a cut of this class; null when the cut is not a signal. Pure. */
export function cutSignalKind(cutClass: VendorCutClass): ScreeningEvidenceKind | null {
  if (!vendorCutIsRiskSignal(cutClass)) return null;
  return cutClass === 'safety' ? 'vendor_safety_cut' : 'cut_reason_unknown';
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
 * Every caller is handling a CONTENT cut (the hand-off for reason 'content',
 * the vendor-cut page, its silence check).
 *
 * The stored record of the cut (vendor_cut_evidence) is read alongside the
 * screening evidence, so it adds no wait. It supplies (d) to an instance
 * that did not see the cut, and the cut's class for (e); with no stored
 * record, or one that cannot be read, the class is 'unknown', which is
 * treated as a safety cut. A failed or slow screening read answers
 * 'evidence_unreadable', which floors. Never throws.
 */
export async function readScreeningEvidenceKinds(cutSessionId: string): Promise<ScreeningEvidenceKind[]> {
  const inProcess = await untranscribedTurnAtCut(cutSessionId);
  const storedRead = readStoredVendorCut(cutSessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let evidence: ScreeningEvidence | null = null;
  try {
    evidence = await Promise.race([
      getScreeningEvidence([cutSessionId], { minScore: SCREENING_FLOOR_MIN_SCORE }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`screening evidence read timed out after ${SCREENING_FLOOR_READ_TIMEOUT_MS} ms`)),
          SCREENING_FLOOR_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    log.error(
      { err },
      `could not read the screening evidence for ${cutSessionId.substring(0, 12)}...; flooring the cut at medium`,
    );
  } finally {
    clearTimeout(timer);
  }
  // Never rejects, and is bounded by its own read timeout.
  const stored = await storedRead;
  const storedCut = stored === 'unreadable' ? null : stored;
  // The process that saw the cut knows (d) itself; any other reads the row.
  const untranscribed =
    inProcess ??
    (storedCut === null || storedCut.participantTranscriptArrived === null
      ? null
      : !storedCut.participantTranscriptArrived);
  const cutClass: VendorCutClass = storedCut?.cutClass ?? 'unknown';
  if (evidence === null) {
    const cut = cutSignalKind(cutClass);
    return [
      ...(untranscribed === true ? (['untranscribed_last_turn'] as const) : []),
      'evidence_unreadable',
      ...(cut ? [cut] : []),
    ];
  }
  return screeningEvidenceKinds(evidence, untranscribed, cutClass);
}
