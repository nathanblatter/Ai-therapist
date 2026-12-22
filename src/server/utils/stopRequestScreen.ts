// Did the participant ask to stop? A deterministic screen (ai-therapist-487).
//
// The end_session tool takes `participant_requested` from the model. On a
// crisis-flagged session that claim used to be enough to end the call, so a
// model that wanted out only had to say the participant asked. With the strict
// guard on (utils/endSessionGuard.ts), the claim is honoured only when one of
// the participant's own most recent turns reads as a request to stop, checked
// here by code. No model is asked and no prompt wording is involved.
//
// It is deliberately narrow, and wrong in the safe direction: a turn it does
// not recognise (another language, an unusual phrasing) leaves the model's end
// refused, the assistant stays, and the participant can always end the session
// themselves with the End button, which never passes through this.
//
// What must never match is the vocabulary of the crisis itself: "I want to end
// it", "I'm done with everything", "I want to stop living", "I need to leave
// this world", "goodbye everyone". A turn carrying any of those is not a
// request to stop the conversation, whatever else it says.

/** How many of the participant's latest turns are screened. Two, not one: the
 *  tool's own contract has the model say goodbye before calling it, so the
 *  request is usually followed by a short "okay" or "thanks" to that goodbye. */
export const STOP_REQUEST_LOOKBACK_TURNS = 2;

const SESSION_NOUN = '(?:session|call|conversation|chat)';

/** What may follow "I need to go" for it to be about leaving the conversation:
 *  the end of the clause, or a word that does not make "go" or "leave" about
 *  something else ("go through with it", "leave the house more"). */
const LEAVING_TAIL =
  '(?=$|[.!?,]| (?:now|soon|sorry|thanks|thank you|bye|okay|ok|so|and|but|i|for now|to (?:bed|work|class))\\b)';

const STOP_PATTERNS: readonly RegExp[] = [
  // "I need to go", "I have to leave now", "I've got to hang up", "I should get going"
  new RegExp(
    `\\b(?:i|we)(?:'ve| have)? (?:need|have|want|got|ought)(?: to|ta)? (?:go|leave|run|hang up|log off|get going|get off)${LEAVING_TAIL}`,
  ),
  new RegExp(`\\bi(?:'d| would) like to (?:go|leave|hang up)${LEAVING_TAIL}`),
  new RegExp(`\\bi (?:gotta|should|must|better) (?:go|leave|run|hang up|get going)${LEAVING_TAIL}`),
  new RegExp(`\\bi(?:'m| am) (?:going to|gonna) (?:go|leave|hang up|head out|log off)${LEAVING_TAIL}`),
  // "I want to stop", "can we end this call", "let's stop here", "please end the session"
  new RegExp(
    `\\b(?:i (?:want|need|would like|'d like) to|can we|could we|can you|could you|let's|lets|please|i'm going to|i am going to) ` +
      `(?:just )?(?:stop|end|finish|wrap up|be done)(?: (?:here|now|there|for (?:now|today|tonight))| (?:the|this|our) ${SESSION_NOUN}| talking)?[.!?]*$`,
  ),
  new RegExp(`\\b(?:stop|end|finish) (?:the|this|our) (?:session|call|conversation|chat)\\b`),
  // "I'm done", "I'm done talking", "I'm done for today", "that's all for now"
  /\bi(?:'m| am) (?:done|finished)(?: (?:talking|here|for (?:now|today|tonight)|with (?:this|the) (?:session|call|conversation|chat)))?[.!?]*$/,
  /\bthat(?:'s| is) (?:all|enough|it) for (?:now|today|tonight)\b/,
  // "I don't want to talk (about this) (anymore)"
  /\bi (?:don't|do not|dont) (?:want|wanna)(?: to)? (?:talk|do this|continue|keep (?:talking|going))\b/,
  // Leave-taking on its own
  /\b(?:good ?bye|bye(?: bye)?|good ?night|talk (?:to you )?later|see you(?: later)?)\b/,
];

/** The crisis's own words: a turn with any of these is never a stop request. */
const NEVER_A_STOP_REQUEST: readonly RegExp[] = [
  /\b(?:end|stop|finish|leave|done with|quit) (?:it all|it|my life|life|living|everything|this world|the world|myself|the pain)\b/,
  /\b(?:kill|hurt|harm) (?:myself|me)\b/,
  /\b(?:die|dying|dead|suicide|suicidal|overdose|never wake up|not be here|not wake up|disappear)\b/,
  /\b(?:forever|for good|for the last time|one last time)\b/,
  /\b(?:good ?bye|bye) (?:everyone|everybody|world|to (?:everyone|everybody|the world|my))\b/,
  /\bgo (?:to sleep|away) (?:and|forever)\b/,
];

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9' .!?,]+/g, ' ')
    .replace(/ ?, ?/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when this one participant turn reads as a request to stop. Pure. */
export function isStopRequest(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const turn = normalise(text);
  if (!turn || turn.length > 400) return false;
  if (NEVER_A_STOP_REQUEST.some((re) => re.test(turn))) return false;
  return STOP_PATTERNS.some((re) => re.test(turn));
}

/** True when any of the given turns (the participant's latest, newest first)
 *  reads as a request to stop. Only the first STOP_REQUEST_LOOKBACK_TURNS are
 *  looked at. Pure. */
export function participantAskedToStop(latestTurns: readonly unknown[]): boolean {
  return latestTurns.slice(0, STOP_REQUEST_LOOKBACK_TURNS).some(isStopRequest);
}
