// How the opening disclosure ends, shared by the GPT-Live client, the Grok
// proxy and the typed-chat opening line so all three backends stay identical.
//
// The disclosure itself never changes. With features.lead_conversation_enabled
// on (see server/utils/sessionHelpers.ts resolveLeadConversation), the opening
// ends with an invitation to name a focus instead of falling silent, which is
// what the base prompt's own example disclaimer already does ("What would you
// like to talk about?"). Off, the text is exactly what shipped before.

/** Voice: the instruction that follows "Say this phrase exactly: '...'". */
export function openingDeliveryInstruction(leadConversation: boolean): string {
  return leadConversation
    ? 'Say it immediately, before the participant speaks. Then, in the same turn, ask one short, open question inviting them to share what they would like to focus on today, and listen.'
    : 'Say it immediately, before the participant speaks, then pause and listen.';
}

/** Typed chat: the sentence appended to the server-authored opening line. */
export const CHAT_OPENING_INVITATION = 'What would you like to focus on today?';

// ---------------------------------------------------------------------------
// GPT-Live opening (ai-therapist-214)
// ---------------------------------------------------------------------------
// The browser used to author this text and append it on its data channel. The
// data channel is now locked, so the server authors and delivers it over the
// sideband; the browser keeps a copy only as the fallback for a session the
// server did not lock. Both build it here, so the two can never drift. The
// wording is the browser's, verbatim.

/** Crisis contact as GET /api/config/crisis serves it. */
export interface OpeningCrisisContact {
  hotline?: string;
  phone?: string;
  text?: string;
  enabled?: boolean;
}

/** What GET /api/config/crisis serves when system_config has no crisis_contact. */
export const DEFAULT_CRISIS_CONTACT: Required<OpeningCrisisContact> = {
  hotline: '988 Suicide & Crisis Lifeline',
  phone: '988',
  text: 'Text HOME to 741741',
  enabled: true,
};

const OPENING_LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  'es-ES': 'Spanish from Spain (Español de España)',
  'es-419': 'Latin American Spanish (Español Latinoamericano)',
  'fr-FR': 'French from France (Français de France)',
  'fr-CA': 'Québécois French (Français Québécois)',
  'pt-BR': 'Brazilian Portuguese (Português Brasileiro)',
  'pt-PT': 'European Portuguese (Português Europeu)',
  de: 'German',
  it: 'Italian',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  ar: 'Arabic',
  hi: 'Hindi',
  ru: 'Russian',
};

/**
 * The configured text line as the words that follow "text": "HOME to 741741".
 * system_config.crisis_contact.text is stored both ways ("HOME to 741741" since
 * migration 090, "Text HOME to 741741" in the fallback defaults and on older
 * rows), and a renderer that assumed one form printed "text Text HOME to
 * 741741" or "hOME to 741741" for the other. Every participant-facing sentence
 * goes through this and writes the word "text" itself ("Text: HOME to 741741"
 * is accepted too). Empty when unset, or when the value is only the word.
 */
export function crisisTextLineWords(text: string | null | undefined): string {
  return typeof text === 'string' ? text.trim().replace(/^text(?:\s*:\s*|\s+|$)/i, '') : '';
}

/** " or text HOME to 741741" (with `lead`), or '' when no text line is configured. */
export function crisisTextLinePhrase(text: string | null | undefined, lead = ' or '): string {
  const words = crisisTextLineWords(text);
  return words ? `${lead}text ${words}` : '';
}

/** The AI disclosure preamble. `includeVoiceNote` adds the microphone line.
 *  Pass `customPreamble` (e.g. for non-therapy / welfare organizations) to
 *  override the default therapy-study disclosure verbatim. */
export function openingPreamble(
  crisis: OpeningCrisisContact,
  includeVoiceNote = true,
  customPreamble?: string,
): string {
  if (customPreamble && customPreamble.trim()) return customPreamble.trim();
  const crisisText = crisis.enabled
    ? `call the ${crisis.hotline} crisis line at ${crisis.phone}${crisisTextLinePhrase(crisis.text)}`
    : 'call or text 988 (Suicide and Crisis Lifeline), or call 911 for immediate danger';

  const voiceNote = includeVoiceNote
    ? ` Also, please note that your microphone is off by default. If you'd like to talk using voice, you'll need to press the red mic toggle button to turn it on.`
    : '';

  return `Hello! I'm an AI mental health support assistant here to listen and provide encouragement and coping ideas. I am not a licensed therapist or doctor, so I can't diagnose conditions or provide medical advice. Please remember, if you're in crisis, you should ${crisisText}.${voiceNote} Thanks again for being willing to talk, I'm glad you're here with me today.`;
}

/** "Say this phrase exactly[ in <language>]: '<preamble>'" (logged as the initial prompt). */
export function liveOpeningInitialPrompt(
  language: string,
  crisis: OpeningCrisisContact,
  customPreamble?: string,
): string {
  const basePrompt = openingPreamble(crisis, true, customPreamble);
  if (language === 'en') return `Say this phrase exactly: '${basePrompt}'`;
  const langName = OPENING_LANGUAGE_NAMES[language] || language;
  return `Say this phrase exactly in ${langName}: '${basePrompt}'`;
}

/** The full instructions append that makes a GPT-Live session speak its opening. */
export function liveOpeningInstruction(
  language: string,
  crisis: OpeningCrisisContact,
  leadConversation: boolean,
  customPreamble?: string,
) {
  const initialPrompt = liveOpeningInitialPrompt(language, crisis, customPreamble);
  return {
    text: `${initialPrompt} ${openingDeliveryInstruction(leadConversation)}`,
    logMessage: `Initial prompt: ${initialPrompt}`,
  };
}

// The recovery speak-first instruction itself lives in shared/recoveryPrompt.ts
// (buildRecoverySpeakFirstNudge); this is only its log label.
export const LIVE_RECOVERY_NUDGE_LOG = 'Recovery session: speak-first nudge';
