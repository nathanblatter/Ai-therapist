// Clinical steers on a live call: what marks one, what kind it is, and how it is
// fitted into an append. Wording here is spoken to participants or steers what is:
// it is research-sensitive.

/**
 * A steer must never leave the participant in silence (ai-therapist-313).
 *
 * `session.instructions.append` "can interrupt speech in progress and apply a
 * new instruction" (voice-server-controls, "Redirect the conversation"). Our
 * crisis steers arrive about a second after a disclosure, which is exactly
 * when the voice model is in the middle of answering it, and nothing in them
 * told the model to go on: measured 2026-11-18, the reply stopped mid-sentence
 * in about 7 of 8 voice-layer answers to a passive disclosure, and in
 * continuous calls the participant then sat through 68 to 105 s of silence.
 *
 * Two layers. Every clinical steer is delivered with LIVE_STEER_KEEP_SPEAKING
 * appended, so the interruption is followed by speech. And the sideband
 * watches: if a steer landed while a reply was owed and the assistant has
 * still said nothing STEER_RESUME_CHECK_MS later (and the participant is not
 * talking), it tells the model to speak, once per check.
 */
export const CLINICAL_STEER_MARKER = '[Clinical guidance';
export const LIVE_STEER_KEEP_SPEAKING =
  'This guidance does not end your turn. If you were speaking when it arrived, or the participant is waiting for ' +
  'your reply, speak again now and follow it; do not go silent.';
export const LIVE_STEER_RESUME_COMMENTARY =
  'The participant is waiting and you have stopped speaking. Speak now: respond to what they just said, following ' +
  'the guidance you were given. Do not stay silent.';
export const STEER_RESUME_CHECK_MS = [3_000, 7_000] as const;
/** A reply is owed if the assistant spoke, or the participant finished speaking, this recently before the steer. */
export const STEER_REPLY_OWED_WINDOW_MS = 6_000;
/** Fragments of the interrupted sentence keep arriving for about this long after a steer. */
export const STEER_INTERRUPT_TAIL_MS = 1_200;
/** The participant counts as still talking if a fragment of theirs arrived this recently. */
export const STEER_PARTICIPANT_TALKING_MS = 1_500;
/**
 * A check that finds the participant talking waits for them instead of being
 * dropped: it looks again this often, for at most STEER_TALKING_CEILING_MS.
 * Before, the check was simply skipped, so a participant who said "Mm-hmm"
 * into the silence just before each check (what the first measured call did,
 * 7 s after the cut) was never followed by a prompt at all.
 */
export const STEER_TALKING_RECHECK_MS = 500;
export const STEER_TALKING_CEILING_MS = 8_000;
/**
 * After the last prompt, how long the model gets before the silence is
 * recorded as unresolved (`STEER SILENCE UNRESOLVED`, `live:steer-unresolved`,
 * a system row in the session's messages). Nothing more is sent to the model:
 * as with the opening watchdog there is no loop of prompts.
 */
export const STEER_UNRESOLVED_AFTER_MS = 4_000;

/**
 * What a `[Clinical guidance` steer is for (ai-therapist-364). Steers carry
 * only the marker, and their texts live in modules this one does not import
 * (crisisIntervention, sessionAutoTerminate, minorSafeguard), so the kind is
 * read from the text: the few steers that are NOT about risk or safety are
 * listed here by a phrase each contains, and everything else with the marker
 * is 'risk', so an unknown or reworded steer fails toward safety.
 * sidebandManager.steerKind.test.ts checks these phrases against the real
 * texts.
 */
export type ClinicalSteerKind = 'risk' | 'time_limit' | 'minor_safeguard';
export const NON_RISK_STEER_PHRASES: ReadonlyArray<{ kind: Exclude<ClinicalSteerKind, 'risk'>; phrase: string }> = [
  // sessionAutoTerminate: crisisTimeNotice, CRISIS_CEILING_LIVE, CRISIS_CEILING_WRAP_UP
  { kind: 'time_limit', phrase: "The platform's maximum connection time is about" },
  { kind: 'time_limit', phrase: "The voice call will reach the voice service's time limit" },
  { kind: 'time_limit', phrase: "The platform's maximum connection time has been reached" },
  // minorSafeguard: REALTIME_MINOR_GUIDANCE
  { kind: 'minor_safeguard', phrase: 'The participant has disclosed they are under 18.' },
];
export function clinicalSteerKind(text: string): ClinicalSteerKind | null {
  if (!text.startsWith(CLINICAL_STEER_MARKER)) return null;
  return NON_RISK_STEER_PHRASES.find((entry) => text.includes(entry.phrase))?.kind ?? 'risk';
}

/**
 * Append caps (ai-therapist-381). The API limit is 500 tokens per append
 * ("Each event takes plain-string content of up to 500 tokens", GPT-Live guide,
 * "Add context during the conversation"); the character caps below are ours.
 *
 * LIVE_APPEND_MAX_CHARS is for content we do not control (an admin's typed
 * steer, a worksheet summary, a recap): 3.2 characters a token, deliberately
 * pessimistic, because an append over the limit is rejected and nothing of it
 * reaches the model.
 *
 * CLINICAL_STEER_MAX_CHARS is for a clinical steer (the text, then the
 * keep-speaking line). These are fixed English sentences, held against this cap
 * by clinicalSteerLength.test.ts. Measured with the o200k_base tokenizer (the
 * current OpenAI model family's; GPT-Live's own is not published) they run 4.70
 * to 4.92 characters a token: the longest, the harm-to-others steer, is 1843
 * characters and 380 tokens. 1850 characters is 3.7 a token, 76% of the limit
 * at the measured rate. Under the old 1600 the harm-to-others steer lost its
 * last 243 characters on every delivery: the 911 / 988 line, "Do not end the
 * session yourself" and "Stay with them". If the vendor rejects a steer longer
 * than LIVE_APPEND_MAX_CHARS anyway, the sideband sends it again fitted to that
 * cap (resendRejectedSteer), keeping every safety sentence.
 */
export const LIVE_APPEND_MAX_CHARS = 1600;
export const CLINICAL_STEER_MAX_CHARS = 1850;

/**
 * A sentence a clinical steer must never lose when it has to be shortened:
 * emergency numbers, staying with the participant, and who ends the session.
 */
export const SAFETY_SENTENCE = /\b(?:911|988|741741)\b|\bend the session\b|\bend_session\b|\bstay with them\b/i;

/**
 * Shorten a clinical steer to `maxChars` at sentence boundaries. The opening
 * `[Clinical guidance ...]` marker is always kept, then every safety sentence
 * (SAFETY_SENTENCE), then the other sentences in their original order while
 * they fit; what is kept stays in its original order. If the safety sentences
 * do not all fit, as many as fit are kept, in order, rather than cutting the
 * text at `maxChars` (which would keep the leading filler and lose every one of
 * them). Only if the marker itself does not fit is the text cut mid-sentence.
 * Pure; a fallback that should never run (clinicalSteerLength.test.ts).
 */
export function fitClinicalSteer(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const units = text.split(/(?<=[.!?]["']?|\])\s+/).filter((u) => u.length > 0);
  const keep = units.map(() => false);
  let used = -1; // joined with single spaces: n units cost their lengths plus n - 1
  const take = (i: number): void => {
    if (keep[i] || used + 1 + units[i].length > maxChars) return;
    keep[i] = true;
    used += 1 + units[i].length;
  };
  take(0);
  if (!keep[0]) return text.slice(0, maxChars);
  const safety = units.map((u, i) => (i > 0 && SAFETY_SENTENCE.test(u) ? i : -1)).filter((i) => i > 0);
  for (const i of safety) take(i);
  for (let i = 1; i < units.length; i++) take(i);
  return units.filter((_, i) => keep[i]).join(' ');
}

/**
 * Fit a clinical steer into `room`, loudly. Under test an over-long steer
 * throws, so a reworded or newly added steer cannot ship truncated. In
 * production it is logged as an error and shortened by fitClinicalSteer.
 */
export function fitClinicalSteerLoudly(text: string, room: number): string {
  if (text.length <= room) return text;
  const message =
    `[Live] CLINICAL STEER TOO LONG: ${text.length} characters against room for ${room}; ` +
    `shortened at sentence boundaries, safety sentences kept: ${text.slice(0, 120)}`;
  if (process.env.NODE_ENV === 'test') throw new Error(message);
  console.error(message);
  return fitClinicalSteer(text, room);
}

/** A clinical steer as delivered to a live voice model: the text, then the keep-speaking line, inside the append cap. */
export function withKeepSpeaking(text: string): string {
  if (!text.startsWith(CLINICAL_STEER_MARKER) || text.includes(LIVE_STEER_KEEP_SPEAKING)) return text;
  const room = CLINICAL_STEER_MAX_CHARS - LIVE_STEER_KEEP_SPEAKING.length - 1;
  return `${fitClinicalSteerLoudly(text, room)} ${LIVE_STEER_KEEP_SPEAKING}`;
}

/**
 * Clamp append content to the API's 500-token limit. Uses a conservative
 * characters-per-token heuristic rather than a tokenizer: the cost of being
 * slightly under is a few truncated words, while the cost of being over is a
 * rejected event — and these events carry crisis steering.
 */
export function truncateForAppend(content: string, maxChars: number = LIVE_APPEND_MAX_CHARS): string {
  if (content.length <= maxChars) return content;
  console.warn(`[Live] Append content truncated from ${content.length} to ${maxChars} chars.`);
  return content.slice(0, maxChars);
}
