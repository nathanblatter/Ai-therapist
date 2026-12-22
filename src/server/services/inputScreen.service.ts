// Inputs are data, not instructions (ai-therapist-489): the switch for the
// check-in framing, and the staff event raised when text was kept out of what
// the model reads.
//
// Two places remove text before it reaches the model, both with the
// deterministic screen in utils/memoryScreen.ts:
//   - the pre-session check-in's topic and goal, written into the system
//     prompt at session start (utils/promptContext.ts screenCheckinForPrompt);
//   - the voice re-grounding recap, a model summary of the raw transcript
//     appended as quiet context mid-session (services/regroundingRecap.ts).
// The participant is told nothing and nothing they see changes. Staff are
// told every time, by reportInputScreened below.
//
// The switch: system_config.checkin_block_framing = {"enabled": true}. Only a
// literal true turns it on; an absent row, a malformed value, a failed or a
// slow read is off, and off is the prompt exactly as it was before this
// module existed.
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';

const log = createLogger('inputScreen');

export const CHECKIN_FRAMING_CONFIG_KEY = 'checkin_block_framing';

/** Longest the switch read may take. It sits in front of every session start,
 *  so a slow database must not hold the participant up: slower is off. */
export const CHECKIN_FRAMING_SWITCH_TIMEOUT_MS = 1_000;

/** Is the check-in framing switched on in this environment? Never throws. */
export async function checkinBlockFramingEnabled(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(CHECKIN_FRAMING_CONFIG_KEY),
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
    log.warn({ err }, `could not read ${CHECKIN_FRAMING_CONFIG_KEY}; treating the check-in framing as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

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
 * Tell staff that text was kept out of what the model reads. One structured
 * warning in the server log and one live event, per session and source.
 *
 * Carries the session, where the text came from, which field and why: never
 * the text. Staff already have the text where they have always had it (the
 * session's stored check-in; the transcript). Never throws: a report that
 * cannot be delivered must not cost the participant their session.
 */
export function reportInputScreened(sessionId: string, source: InputScreenSource, items: InputScreenedItem[]): void {
  if (items.length === 0) return;
  try {
    log.warn(
      { sessionId, source, items },
      `[input-screen] ${source}: ${items.map((i) => `${i.field} (${i.reason})`).join(', ')} kept out of the model's ` +
        `context for ${sessionId}: it was shaped like an instruction to the assistant`,
    );
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        INPUT_SCREENED_EVENT,
        {
          sessionId,
          component: 'input_screen',
          source,
          items,
          message:
            source === 'checkin'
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
