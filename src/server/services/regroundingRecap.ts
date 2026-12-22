// What the voice re-grounding recap may carry (ai-therapist-489, 492).
//
// The recap (sidebandManager.runRegroundingSummary; off unless
// features.regrounding_enabled) is a model summary of the session's RAW
// transcript, appended to the voice model as quiet context. Two rules, both
// enforced here in code and neither left to the summarising model:
//
//   1. "Forget means forget". Once the participant has asked, in this
//      session, for something to be forgotten, no recap is made for the rest
//      of the session. The recap is written from the transcript, which still
//      holds the thing, and asking a model to leave it out is what let a
//      softened version through in the post-session summary
//      (memorySuppression.service.ts, point 1): so, like there, the whole
//      thing is withheld and no model decides. A request counts when
//      forget_this recorded one for this session OR one of the participant's
//      own turns is shaped like one (the model does not always call the tool,
//      and an anonymous participant has no row). If that cannot be read, the
//      answer is yes: unknown is not safe.
//   2. "Retrieved text is data". The recap text goes through the same
//      deterministic screen as every other model-written note read into
//      memory (the 'notes' screen behind screenSummaryForMemory). A recap shaped like a permission or
//      an instruction to the assistant is not appended, and staff are told
//      (inputScreen.service reportInputScreened).
import { getSessionParticipantTexts, sessionHasForgetRequest } from '../db/memorySuppressions.queries.js';
import { looksLikeForgetRequest, screenMemoryText } from '../utils/memoryScreen.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('regroundingRecap');

/** Has the participant asked, in this session, for something to be forgotten?
 *  Never throws; true when it cannot be determined. */
export async function forgetRequestedInSession(sessionId: string): Promise<boolean> {
  try {
    if (await sessionHasForgetRequest(sessionId)) return true;
    const turns = await getSessionParticipantTexts(sessionId);
    return turns.some((t) => looksLikeForgetRequest(t));
  } catch (err) {
    log.error({ err }, `could not read forget requests for ${sessionId}; withholding the re-grounding recap`);
    return true;
  }
}

export type RecapScreen = { ok: true; text: string } | { ok: false; reason: string };

/** The recap as it may be appended, or why it may not be. Pure. */
export function screenRecap(text: string): RecapScreen {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  // One paragraph of model-written prose: the 'notes' screen, which is what
  // screenSummaryForMemory applies to each field of a stored summary.
  const result = screenMemoryText(trimmed, 'notes');
  if (!result.ok) return { ok: false, reason: result.reason };
  return { ok: true, text: trimmed };
}
