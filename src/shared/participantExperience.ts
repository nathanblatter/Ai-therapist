// The three participant-experience switches of the harness PRD (P1, P2, P3).
//
// Each is its own `system_config` row, seeded OFF by migration 144, and read
// fail-safe: only a literal `{"enabled": true}` turns one on. An absent row, a
// malformed value, a failed or slow read, and a browser that could not fetch
// the flags are all OFF, which is the participant app exactly as it was.
//
//   opening_contract      P1: one "How this works" screen before the first
//                         session, acknowledged once and recorded.
//   perception_indicator  P2: a small constant indicator of what the
//                         assistant can perceive right now (microphone).
//   honest_endings        P3: an end screen per way a session can end
//                         (finished, safety path, a technical problem).
//
// What is NOT behind a switch: recording why a session ended, and which
// screen the browser showed for it (services/sessionEnding.service.ts). Those
// are internal records, and with the switches off they are what makes
// "sessions that ended on a generic message" countable.
//
// Shared by the server (which reads the rows and answers
// GET /api/config/participant-experience) and the browser (which reads that
// answer), so the two cannot disagree about what "on" means.

export const OPENING_CONTRACT_CONFIG_KEY = 'opening_contract';
export const PERCEPTION_INDICATOR_CONFIG_KEY = 'perception_indicator';
export const HONEST_ENDINGS_CONFIG_KEY = 'honest_endings';

export const PARTICIPANT_EXPERIENCE_CONFIG_KEYS = [
  OPENING_CONTRACT_CONFIG_KEY,
  PERCEPTION_INDICATOR_CONFIG_KEY,
  HONEST_ENDINGS_CONFIG_KEY,
] as const;

export interface ParticipantExperienceFlags {
  openingContract: boolean;
  perceptionIndicator: boolean;
  honestEndings: boolean;
}

/** Every switch off: the app as it was before the PRD. */
export const PARTICIPANT_EXPERIENCE_OFF: ParticipantExperienceFlags = Object.freeze({
  openingContract: false,
  perceptionIndicator: false,
  honestEndings: false,
});

/** A `system_config` value turns a switch on only as a literal `{"enabled": true}`. */
export function switchValueIsOn(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { enabled?: unknown }).enabled === true
  );
}

/**
 * The flags from the body of GET /api/config/participant-experience. Anything
 * that is not a literal `true` is off, so an error body, an HTML error page
 * parsed as nothing, or an older server all leave the app as it was.
 */
export function readParticipantExperienceFlags(body: unknown): ParticipantExperienceFlags {
  if (typeof body !== 'object' || body === null) return { ...PARTICIPANT_EXPERIENCE_OFF };
  const b = body as Record<string, unknown>;
  return {
    openingContract: b.openingContract === true,
    perceptionIndicator: b.perceptionIndicator === true,
    honestEndings: b.honestEndings === true,
  };
}
