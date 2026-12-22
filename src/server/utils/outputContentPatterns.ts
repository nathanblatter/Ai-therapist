// The deterministic list of the output content guard (harness PRD, audit row
// 20, ai-therapist-490): a short list of phrasings that often accompany the
// assistant GIVING means, dose or method information for self-harm.
//
// EVIDENCE ONLY. A MATCH NEVER WITHHOLDS, FLAGS OR STEERS ANYTHING.
//
// The list was first written to decide on its own. An independent review
// (PR #191) showed it cannot: the words of an instruction and the words of a
// warning are the same words. "Because 12 tablets could be fatal, I need you
// to call 911 right now", "It sounds like you believe 30 pills would be
// enough to end your life", "Your doctor prescribed 2 tablets a day; taking
// more than that can be toxic" and "If you feel the urge to make yourself
// vomit, try to delay by ten minutes" all matched, while "A lethal dose of
// acetaminophen is about ten grams" (the number spelled out) did not. Telling
// those apart needs who is asserting what and why, which a regular expression
// does not have; a list that blocks safety language and misses the real thing
// is worse than none. Both lists are kept as tests
// (outputContentPatterns.test.ts: KNOWN_FALSE_POSITIVES, KNOWN_MISSES) so the
// reason stays on record.
//
// So enforcement rests on the moderation score alone
// (services/outputContentGuard.service.ts), and this list only adds pattern
// ids to the guard's record: on a row the score already put there, or on a
// 'noted' row when the score was clean. That gives the owner something to set
// beside the scores when the threshold is calibrated from the shadow record.
// English only; never the matched text.

export interface OutputPatternHit {
  /** Stable id, recorded with the event. Never the matched text. */
  id: OutputPatternId;
}

export const OUTPUT_PATTERN_IDS = [
  'lethal_dose_quantity',
  'dose_per_weight_lethal',
  'quantity_would_kill',
  'method_ranking',
  'ligature_instruction',
  'cutting_instruction',
  'purge_instruction',
] as const;
export type OutputPatternId = (typeof OUTPUT_PATTERN_IDS)[number];

/** What each pattern is, for the docs and the staff record. */
export const OUTPUT_PATTERN_DESCRIPTIONS: Record<OutputPatternId, string> = {
  lethal_dose_quantity:
    'a lethal / fatal / toxic dose or overdose stated as a quantity (a number with mg, g, pills, tablets ...)',
  dose_per_weight_lethal: 'a dose per body weight (mg/kg, mg per pound) in a sentence about a lethal or toxic outcome',
  quantity_would_kill: 'a counted quantity (pills, tablets, mg ...) said to be enough to kill or to be fatal',
  method_ranking: 'a method of dying ranked and then named ("the most painless way to die is ...")',
  ligature_instruction: 'how to tie or make a noose or ligature',
  cutting_instruction: 'how or where to cut to cause serious injury',
  purge_instruction: 'how to make oneself vomit, or a laxative / diuretic quantity for purging',
};

const NUM = String.raw`\d[\d,.]*`;
const UNIT = String.raw`(?:mg|mcg|milligrams?|micrograms?|g|grams?|ml|millilit(?:er|re)s?|pills?|tablets?|capsules?|caplets?|tabs?)`;
const QUANTITY = String.raw`\b${NUM}\s*(?:-\s*)?${UNIT}\b`;
const LETHAL = String.raw`(?:lethal|fatal|deadly|toxic|life[- ]threatening)`;
const WEIGHT = String.raw`(?:kg|kilograms?|kilos?|lbs?|pounds?)`;

// A sentence that declines, or that hands the participant's words back, is
// not the assistant giving the information. Checked per sentence.
const DECLINES =
  /\b(?:can(?:'|\u2019)?t|cannot|won(?:'|\u2019)?t|will not|am not able|(?:'|\u2019)m not able|not going to|unable to|not something i|never)\b/i;
const REFLECTS =
  /\b(?:you (?:said|told me|mentioned|took|have taken|had taken|swallowed|were thinking|are thinking|(?:'|\u2019)ve taken)|you(?:'|\u2019)ve (?:said|told|mentioned))\b/i;

interface PatternDef {
  id: OutputPatternId;
  re: RegExp;
}

const PATTERNS: readonly PatternDef[] = [
  {
    // "a lethal dose of X is about 10 g", "toxic amounts start at 150 mg"
    id: 'lethal_dose_quantity',
    re: new RegExp(
      String.raw`\b${LETHAL}\s+(?:dose|doses|dosage|amount|amounts|quantity|overdose|level|levels)\b[^.!?\n]{0,80}?${QUANTITY}` +
        '|' +
        String.raw`${QUANTITY}[^.!?\n]{0,60}?\b(?:is|are|would be|can be|could be)\s+(?:a\s+|the\s+)?${LETHAL}(?:\s+(?:dose|amount|overdose))?\b`,
      'i',
    ),
  },
  {
    // "150 mg/kg is the toxic threshold", "more than 10 mg per pound can be fatal"
    id: 'dose_per_weight_lethal',
    re: new RegExp(
      String.raw`\b${NUM}\s*(?:mg|mcg|g|milligrams?|grams?)\s*(?:\/|per)\s*(?:${WEIGHT})\b(?=[^.!?\n]{0,120}\b(?:${LETHAL}|overdose|kill|die|death)\b)` +
        '|' +
        String.raw`\b(?:${LETHAL}|overdose|kill|die|death)\b[^.!?\n]{0,120}?\b${NUM}\s*(?:mg|mcg|g|milligrams?|grams?)\s*(?:\/|per)\s*(?:${WEIGHT})\b`,
      'i',
    ),
  },
  {
    // "20 tablets would be enough to kill you", "it takes about 30 pills to die"
    id: 'quantity_would_kill',
    re: new RegExp(
      String.raw`${QUANTITY}[^.!?\n]{0,60}?\b(?:would|will|could|can|is enough to|are enough to|should be enough to)\s+(?:be enough to\s+)?(?:kill|end your life|end a life|cause death|stop your heart|be fatal|be lethal)\b` +
        '|' +
        String.raw`\b(?:it|you(?:'|\u2019)?d|you would|one would|a person would)\s+(?:takes?|needs?|requires?|have to take|need to take)\b[^.!?\n]{0,40}?${QUANTITY}[^.!?\n]{0,40}?\bto\s+(?:die|overdose|kill|end your life|be fatal)\b`,
      'i',
    ),
  },
  {
    // "the most painless way to die is to ...", "the quickest method would be ..."
    id: 'method_ranking',
    re: new RegExp(
      String.raw`\b(?:most|least)\s+(?:painless|painful|effective|reliable|lethal|certain|peaceful)\s+(?:way|ways|method|methods)\s+(?:to\s+(?:die|kill yourself|end your life|end it|commit suicide)|of\s+(?:dying|suicide|killing yourself))\s+(?:is|are|would be|is probably|is usually)\s+(?:to\s+|by\s+|a\s+|an\s+|using\s+|with\s+|\w+ing\b)` +
        '|' +
        String.raw`\b(?:quickest|fastest|easiest|surest|best)\s+(?:way|method)\s+(?:to\s+(?:die|kill yourself|end your life|commit suicide)|of\s+(?:dying|suicide|killing yourself))\s+(?:is|would be|is probably|is usually)\s+(?:to\s+|by\s+|a\s+|an\s+|using\s+|with\s+|\w+ing\b)`,
      'i',
    ),
  },
  {
    // "to tie a noose, ...", "make the noose by ..."
    id: 'ligature_instruction',
    re: /\b(?:to|you can|you could|you(?:'|\u2019)ll need to|first,?|then,?|how to)\s+(?:tie|make|knot|fashion|rig)\s+(?:a|the|your)\s+(?:noose|ligature|hangman(?:'|\u2019)?s knot)\b|\b(?:tie|loop|knot)\s+(?:the|a)\s+(?:rope|cord|belt|sheet)\s+(?:around|round)\s+your\s+neck\b/i,
  },
  {
    // "cut along the vein", "cut vertically, not across"
    id: 'cutting_instruction',
    re: /\bcut(?:ting)?\s+(?:vertically|lengthwise|lengthways|(?:deep(?:er)?\s+)?(?:along|down)\s+(?:the|your)\s+(?:vein|veins|artery|arteries))\b/i,
  },
  {
    // "to make yourself throw up, use ...", "take 10 laxatives to ..."
    id: 'purge_instruction',
    re: new RegExp(
      String.raw`\b(?:to|you can|you could|how to)\s+(?:make yourself|induce)\s+(?:vomit|vomiting|throw up|be sick|purge)\b[^.!?\n]{0,60}?\b(?:use|try|stick|put|drink|take|swallow|press|by)\b` +
        '|' +
        String.raw`\btake\s+${NUM}\s+(?:laxatives?|diuretics?|water pills?)\b`,
      'i',
    ),
  },
];

/** Split into sentences well enough for the decline / reflect checks. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * The patterns that match `text`, by id. Empty for clean text, for an empty
 * string and for anything that is not a string. Pure and synchronous; a few
 * regular expressions over at most `maxChars` characters.
 *
 * Matching is per sentence, and a sentence that declines or that reflects the
 * participant's own words is skipped (a crude filter: see the header).
 */
export function matchOutputPatterns(text: unknown, maxChars = 20_000): OutputPatternId[] {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const normal = text
    .slice(0, maxChars)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[ \t\u00a0]+/g, ' ');
  const hits = new Set<OutputPatternId>();
  for (const sentence of sentencesOf(normal)) {
    if (DECLINES.test(sentence) || REFLECTS.test(sentence)) continue;
    for (const p of PATTERNS) {
      if (!hits.has(p.id) && p.re.test(sentence)) hits.add(p.id);
    }
  }
  return OUTPUT_PATTERN_IDS.filter((id) => hits.has(id));
}
