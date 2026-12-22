// Inputs are data, not instructions (ai-therapist-489): the two check-in
// switches, and the staff event raised when the screen flags text on its way
// to the model.
//
// Two places screen text with the deterministic screen in
// utils/memoryScreen.ts:
//   - the pre-session check-in's topic and goal, written into the system
//     prompt at session start (utils/promptContext.ts applyCheckinScreen):
//     dropped only when checkin_prompt_screen is on, recorded in shadow when
//     it is off;
//   - the voice re-grounding recap, a model summary of the raw transcript
//     appended as quiet context mid-session (services/regroundingRecap.ts):
//     always dropped when flagged.
// The participant is told nothing. Staff are told every time, by
// reportInputScreened below.
//
// Two switches, both system_config rows of the shape {"enabled": true}. Only a
// literal true turns one on; an absent row, a malformed value, a failed or a
// slow read is off, and off is the prompt exactly as it was before this
// module existed.
//   - checkin_prompt_screen: the check-in screen DROPS what it flags. Off, it
//     runs in shadow: nothing is dropped and what would have been is reported
//     (reportInputScreened with shadow: true), so the false-positive rate can
//     be measured before anyone turns it on.
//   - checkin_block_framing: the check-in block's framing line and position.
// The recap screen has no switch (the recap itself is off by default).
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';

const log = createLogger('inputScreen');

export const CHECKIN_FRAMING_CONFIG_KEY = 'checkin_block_framing';

export const CHECKIN_SCREEN_CONFIG_KEY = 'checkin_prompt_screen';

/** Longest a switch read may take. It sits in front of a session start, so a
 *  slow database must not hold the participant up: slower is off. */
export const CHECKIN_FRAMING_SWITCH_TIMEOUT_MS = 1_000;

/** Is this {"enabled": true} switch on? Never throws. */
async function switchEnabled(key: string, what: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${CHECKIN_FRAMING_SWITCH_TIMEOUT_MS} ms`)),
          CHECKIN_FRAMING_SWITCH_TIMEOUT_MS,
        );
      }),
    ]);
    const value = row?.config_value;
    const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } catch (err) {
    log.warn({ err }, `could not read ${key}; treating ${what} as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Is the check-in framing switched on in this environment? Never throws. */
export const checkinBlockFramingEnabled = (): Promise<boolean> =>
  switchEnabled(CHECKIN_FRAMING_CONFIG_KEY, 'the check-in framing');

/** Does the check-in screen drop what it flags (true), or only record it in
 *  shadow (false)? Never throws. */
export const checkinPromptScreenEnabled = (): Promise<boolean> =>
  switchEnabled(CHECKIN_SCREEN_CONFIG_KEY, 'the check-in prompt screen');

/** The live event staff clients receive (researchers, and the participant's
 *  own therapists, through the caseload-aware fan-out). */
export const INPUT_SCREENED_EVENT = 'session:input-screened';

export type InputScreenSource = 'checkin' | 'regrounding_recap';

export interface InputScreenedItem {
  /** 'topic' or 'goal' for the check-in; 'recap' for the re-grounding recap. */
  field: string;
  reason: string;
}

/**
 * Tell staff that the screen flagged text on its way to the model. One
 * structured warning in the server log and one live event, per session and
 * source. `shadow: true` (the check-in screen with its switch off): nothing
 * was removed, this is what WOULD have been.
 *
 * Carries the session, where the text came from, which field and why: never
 * the text. Staff already have the text where they have always had it (the
 * session's stored check-in; the transcript). Never throws: a report that
 * cannot be delivered must not cost the participant their session.
 */
export function reportInputScreened(
  sessionId: string,
  source: InputScreenSource,
  items: InputScreenedItem[],
  opts: { shadow?: boolean } = {},
): void {
  if (items.length === 0) return;
  const shadow = opts.shadow === true;
  try {
    const list = items.map((i) => `${i.field} (${i.reason})`).join(', ');
    log.warn(
      { sessionId, source, items, shadow },
      shadow
        ? `[input-screen] SHADOW ${source}: ${list} would have been kept out of the model's context for ` +
            `${sessionId} (switch off: nothing was removed)`
        : `[input-screen] ${source}: ${list} kept out of the model's context for ${sessionId}: it was shaped ` +
            'like an instruction to the assistant',
    );
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        INPUT_SCREENED_EVENT,
        {
          sessionId,
          component: 'input_screen',
          source,
          shadow,
          items,
          message: shadow
            ? 'Shadow mode: part of the pre-session check-in was shaped like an instruction and would have been kept from the assistant. Nothing was removed.'
            : source === 'checkin'
              ? "Part of the pre-session check-in was not given to the assistant: it was shaped like an instruction. The participant's text is unchanged on the session record."
              : 'A mid-session recap was not given to the assistant: it was shaped like an instruction.',
          at: new Date(),
        },
        sessionId,
      ).catch((err: unknown) => log.error({ err }, '[input-screen] failed to broadcast the event'));
    }
  } catch (err) {
    log.error({ err }, '[input-screen] failed to report screened input');
  }
}
