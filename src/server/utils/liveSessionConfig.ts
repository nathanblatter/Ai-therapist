// GPT-Live session configuration (gpt-live-1).
//
// GPT-Live splits one Realtime prompt into two. The LIVE model owns speaking
// behaviour only — tone, pace, backchannels, interruptions, and when to hand
// work to the backend. The BACKEND (Responses delegation) owns the clinical
// content: the full therapy system prompt, the modality appendix, the
// participant's check-in and memory, and the tool schemas.
//
// This split is not cosmetic. The live model has a small context window and the
// prompting guide is explicit that copying a long Realtime prompt wholesale into
// `session.instructions` degrades it. Keeping the clinical prompt in the backend
// also means the therapy content keeps running on a model we pin ourselves
// (system_config.live_backend_model) independently of the voice model.

import { getBackendModel } from './backendModels.js';
import type { ToolDefinition } from '../services/toolRegistry.service.js';

import { createLogger } from './logger.js';

const log = createLogger('liveSessionConfig');

/** Model id prefix that routes a session to the GPT-Live backend. */
const LIVE_MODEL_PREFIX = 'gpt-live';

/**
 * Whether a configured ai_model names a GPT-Live voice model. This is the ONLY
 * switch between the Realtime and Live paths — set system_config.ai_model to
 * 'gpt-live-1' to roll forward, back to a gpt-realtime-* id to roll back.
 *
 * Deliberately excludes `gpt-live-transcribe`, which is a transcription model
 * for the Realtime/chained pipeline, not a full-duplex voice model.
 */
export function isLiveModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return model.startsWith(LIVE_MODEL_PREFIX) && !model.startsWith('gpt-live-transcribe');
}

export interface LiveVoice {
  /** API name passed as audio.output.voice. */
  value: string;
  label: string;
  /** Short participant-facing blurb for the voice picker. */
  description: string;
  language: 'English' | 'Portuguese';
  /**
   * Speaking style, not a guarantee of accent fidelity — the docs are explicit
   * that "regional influence describes a voice's speaking style".
   */
  accent: string;
  presentation: 'Feminine' | 'Masculine';
  /**
   * 'natural' voices are derived from a human recording; 'generated' ones are
   * synthesised. Worth recording for the study: voice naturalness plausibly
   * affects therapeutic alliance, so it is a variable an analyst may want.
   */
  source: 'natural' | 'generated';
  /** true for the twelve voices the GPT-Live docs list explicitly. */
  liveNative: boolean;
}

/**
 * The twelve voices introduced with GPT-Live, verbatim from the session guide's
 * voice table. Ordered by language then accent so the picker groups sensibly.
 */
export const LIVE_NATIVE_VOICES: LiveVoice[] = [
  {
    value: 'gleam',
    label: 'Gleam',
    description: 'Bright and clear',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'meridian',
    label: 'Meridian',
    description: 'Even and grounded',
    language: 'English',
    accent: 'North American',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'delta',
    label: 'Delta',
    description: 'Warm Southern lilt',
    language: 'English',
    accent: 'Southern U.S.',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: true,
  },
  {
    value: 'cinder',
    label: 'Cinder',
    description: 'Low and unhurried',
    language: 'English',
    accent: 'Southern U.S.',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: true,
  },
  {
    value: 'vesper',
    label: 'Vesper',
    description: 'Measured and British',
    language: 'English',
    accent: 'British',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'willow',
    label: 'Willow',
    description: 'Soft and Irish',
    language: 'English',
    accent: 'Irish',
    presentation: 'Feminine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'stone',
    label: 'Stone',
    description: 'Steady and Irish',
    language: 'English',
    accent: 'Irish',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'quartz',
    label: 'Quartz',
    description: 'Crisp and Australian',
    language: 'English',
    accent: 'Australian',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: true,
  },
  {
    value: 'ripple',
    label: 'Ripple',
    description: 'Relaxed and Australian',
    language: 'English',
    accent: 'Australian',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'beacon',
    label: 'Beacon',
    description: 'Open and Filipino',
    language: 'English',
    accent: 'Filipino',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: true,
  },
  {
    value: 'bossa',
    label: 'Bossa',
    description: 'Brazilian Portuguese',
    language: 'Portuguese',
    accent: 'Brazilian',
    presentation: 'Feminine',
    source: 'natural',
    liveNative: true,
  },
  {
    value: 'tempo',
    label: 'Tempo',
    description: 'Brazilian Portuguese',
    language: 'Portuguese',
    accent: 'Brazilian',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: true,
  },
];

/**
 * Voices carried over from the Realtime voice set.
 *
 * The session guide calls its twelve "additional voice options" and names
 * `marin` — a Realtime voice — as the GPT-Live default, so the original set is
 * still accepted. They are kept separate from the native list because that is
 * an inference from two documented facts rather than an explicit compatibility
 * statement, and because it matters for the study: participants who already
 * chose one of these keep their voice across the migration instead of being
 * silently reassigned mid-enrollment.
 */
export const LIVE_LEGACY_VOICES: LiveVoice[] = [
  {
    value: 'marin',
    label: 'Marin',
    description: 'Clear and professional',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'natural',
    liveNative: false,
  },
  {
    value: 'cedar',
    label: 'Cedar',
    description: 'Warm and natural',
    language: 'English',
    accent: 'North American',
    presentation: 'Masculine',
    source: 'natural',
    liveNative: false,
  },
  {
    value: 'alloy',
    label: 'Alloy',
    description: 'Neutral and balanced',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'ash',
    label: 'Ash',
    description: 'Clear and articulate',
    language: 'English',
    accent: 'North American',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'ballad',
    label: 'Ballad',
    description: 'Smooth and melodic',
    language: 'English',
    accent: 'British',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'coral',
    label: 'Coral',
    description: 'Gentle and friendly',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'echo',
    label: 'Echo',
    description: 'Warm and approachable',
    language: 'English',
    accent: 'North American',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'sage',
    label: 'Sage',
    description: 'Calm and soothing',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'shimmer',
    label: 'Shimmer',
    description: 'Bright and energetic',
    language: 'English',
    accent: 'North American',
    presentation: 'Feminine',
    source: 'generated',
    liveNative: false,
  },
  {
    value: 'verse',
    label: 'Verse',
    description: 'Dynamic and expressive',
    language: 'English',
    accent: 'North American',
    presentation: 'Masculine',
    source: 'generated',
    liveNative: false,
  },
];

/** Every voice GPT-Live accepts, native first. */
export const LIVE_VOICES: LiveVoice[] = [...LIVE_NATIVE_VOICES, ...LIVE_LEGACY_VOICES];

const LIVE_VOICE_INDEX = new Map(LIVE_VOICES.map((v) => [v.value, v]));

/** The documented GPT-Live default. */
export const LIVE_DEFAULT_VOICE = 'marin';

/** Metadata for a voice, or null when it is not a GPT-Live voice. */
export function getLiveVoice(value: string | null | undefined): LiveVoice | null {
  if (!value) return null;
  return LIVE_VOICE_INDEX.get(value) ?? null;
}

/**
 * Coerce a requested voice to one GPT-Live will accept.
 *
 * An unrecognised voice would otherwise be forwarded to OpenAI and 400 the
 * whole session creation, which the participant experiences as "the session
 * won't start" with no explanation. Falling back is the better failure.
 */
export function resolveLiveVoice(requested: string | null | undefined): string {
  if (requested && LIVE_VOICE_INDEX.has(requested)) return requested;
  if (requested) {
    log.warn(`Voice '${requested}' is not available on GPT-Live; falling back to '${LIVE_DEFAULT_VOICE}'.`);
  }
  return LIVE_DEFAULT_VOICE;
}

/**
 * Voices appropriate for a spoken language.
 *
 * Bossa and Tempo are Portuguese voices; offering them for an English session
 * (or the English voices for a Brazilian Portuguese one) produces a noticeably
 * wrong accent. Returns everything when the language has no dedicated voices,
 * since a mismatched-but-present voice beats an empty picker.
 */
export function liveVoicesForLanguage(languageCode: string | null | undefined): LiveVoice[] {
  const isPortuguese = typeof languageCode === 'string' && languageCode.startsWith('pt');
  const wanted = isPortuguese ? 'Portuguese' : 'English';
  const matches = LIVE_VOICES.filter((v) => v.language === wanted);
  return matches.length > 0 ? matches : LIVE_VOICES;
}

/** Default backend reasoning model for Responses delegation. */
export const LIVE_DEFAULT_BACKEND_MODEL = 'gpt-5.6-terra';

const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * Resolve system_config.live_backend_reasoning_effort for the configured
 * backend. Returns null (send nothing, so the model's own default applies,
 * which is `medium` for every current GPT-5.6 / GPT-6 backend) when the key is
 * unset; also, with a warning, when it is not a recognised effort or the
 * registry marks the backend as taking no effort at all.
 *
 * Exists because effort drives delegation latency: measured 2026-11-18,
 * gpt-6.1-terra at its default `medium` spent ~5x the reasoning tokens of
 * gpt-5.6-terra and the participant waited ~2.4 s longer per delegation; at
 * `low` it was within ~0.4 s. GPT-6 Astra and GPT-6.1 Sol reject `none`
 * (GPT-6 guide, Limitations), so `none` is raised to `low` for models the
 * registry marks as not supporting it rather than letting GPT-Live reject the
 * setting asynchronously (responses_validation_failed) mid-session. `xhigh`
 * and `max` are clamped, with a warning, to LIVE_MAX_REASONING_EFFORT: this
 * resolver serves GPT-Live voice sessions only.
 */
export function resolveBackendReasoningEffort(raw: unknown, backendModel: string): ReasoningEffort | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return null;
  const effort = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  if (effort === null || !(REASONING_EFFORTS as readonly string[]).includes(effort)) {
    log.warn(
      { live_backend_reasoning_effort: raw },
      `system_config.live_backend_reasoning_effort is not one of ${REASONING_EFFORTS.join('|')}; sending no effort`,
    );
    return null;
  }
  const registered = getBackendModel(backendModel);
  // A non-reasoning backend rejects the block, and GPT-Live reports that
  // asynchronously (responses_validation_failed) on every delegation, after
  // session start has already succeeded. Leave it out instead.
  if (registered && !registered.supportsReasoningEffort) {
    log.warn(
      { backendModel, live_backend_reasoning_effort: effort },
      'live_backend_reasoning_effort is set but the backend model takes no reasoning effort; sending none',
    );
    return null;
  }
  if (effort === 'none' && registered?.supportsNoneEffort === false) return 'low';
  if (effort === 'xhigh' || effort === 'max') {
    log.warn(
      { backendModel, live_backend_reasoning_effort: effort, applied: LIVE_MAX_REASONING_EFFORT },
      `live_backend_reasoning_effort '${effort}' is above what a voice session allows; using '${LIVE_MAX_REASONING_EFFORT}'`,
    );
    return LIVE_MAX_REASONING_EFFORT;
  }
  return effort as ReasoningEffort;
}

/**
 * The highest backend reasoning effort a voice session runs at
 * (ai-therapist-364). `xhigh` and `max` are clamped to it by
 * resolveBackendReasoningEffort, which only GPT-Live voice sessions use
 * (typed chat has its own model settings and is untouched). A reasoning
 * backend is silent while it reasons, so the delegation watchdog has to allow
 * a quiet period that grows with the effort (delegationStallMs): 60 s at
 * xhigh/max, which is the silence the watchdog was built to end
 * (ai-therapist-348). `high` allows 30 s, measured; nothing above it has
 * been measured on a voice call.
 */
export const LIVE_MAX_REASONING_EFFORT = 'high' as const satisfies ReasoningEffort;

/**
 * Conversation-layer instructions for the live voice model.
 *
 * Follows the structure the prompting guide prescribes: role and tone, then
 * backchannel policy, then interruption policy, then a delegation policy with
 * the three required labels. Everything clinical is deliberately absent — it
 * lives in the backend prompt below.
 *
 * Backchannels are off (ai-therapist-351). GPT-Live has no session setting for
 * them; the policy line is the only control (prompting guide, "Backchannels").
 * Under the template's "moderate" wording the model said "Mm." over the
 * participant's words and answered into mid-thought pauses.
 *
 * The one substantive addition over the starter template is the safety line.
 * A crisis disclosure must never sit waiting on a backend round-trip, so the
 * live model is told to stay present and respond itself while it delegates,
 * rather than going quiet. The actual crisis handling still runs server-side
 * through runCrisisPipeline and arrives as session.instructions.append.
 */
export function buildLiveInstructions(opts: {
  languageName?: string | null;
  toolNames: string[];
  /** ai-therapist-202 cue arm: tell the voice model psychoeducation lookups exist. */
  psychoeducationCue?: boolean;
  /** features.lead_conversation_enabled: the voice model also guides, not only acknowledges. */
  leadConversation?: boolean;
  /** Domain program type ('therapy' default; 'welfare' uses non-clinical case-support copy). */
  programType?: 'therapy' | 'welfare';
  agencyName?: string;
}): string {
  const { languageName, toolNames } = opts;
  const isWelfare = opts.programType === 'welfare';
  const psychoeducationCue =
    !isWelfare && opts.psychoeducationCue === true && toolNames.includes('retrieve_psychoeducation');

  const languageLine = languageName ? `Speak ${languageName} unless the participant asks you to switch.\n` : '';
  const lead = opts.leadConversation === true;
  const leadLine = lead
    ? 'Guide the conversation: after greetings, help the participant name what they want to focus on today, and keep it moving with one specific follow-up at a time rather than only acknowledging. If they are upset or raise anything about their safety, follow them instead.\n'
    : '';
  const leadDelegateLine = lead
    ? '- The participant gives a short or stalled reply ("I don\'t know", "not much") and the conversation needs a next step.\n'
    : '';

  const capabilities: string[] = isWelfare
    ? ['- Case support & practical guidance: help navigate community services, benefits, paperwork, and next steps.']
    : ["- Therapeutic response: reflective listening, and guidance grounded in the session's active approach."];
  if (toolNames.includes('lookup_community_resources')) {
    capabilities.push(
      '- Community resources: look up vetted local programs, phone numbers, and eligibility notes for housing, food, benefits, employment, and support services.',
    );
  }
  if (toolNames.includes('request_caseworker_followup')) {
    capabilities.push(
      '- Caseworker follow-up: send a structured follow-up or referral request to the human caseworker.',
    );
  }
  if (toolNames.includes('find_worksheet')) {
    capabilities.push(
      '- Worksheets and exercises: find and present a structured exercise that fits what the participant is working on.',
    );
  }
  if (psychoeducationCue) {
    capabilities.push(
      '- Psychoeducation: look up vetted explanations of a condition, a feeling, or how a technique or therapy works.',
    );
  }
  if (toolNames.some((n) => n.startsWith('administer_scale') || n.includes('scale'))) {
    capabilities.push(
      '- Brief measures: administer a short standardized questionnaire when it is clinically indicated.',
    );
  }
  if (toolNames.includes('display_session_recap')) {
    capabilities.push('- Session recap: assemble a summary of what was covered.');
  }
  if (toolNames.includes('end_session')) {
    capabilities.push('- Ending the session: close the session when the participant is ready to finish.');
  }

  const personaLine = isWelfare
    ? `You are a warm, grounded voice support assistant working alongside human caseworkers${opts.agencyName ? ` at ${opts.agencyName}` : ''}.`
    : 'You are a warm, attentive voice companion in a research study on AI support for mental health.';
  const substantiveLine = isWelfare
    ? '- The person describes a practical need, asks about local programs/benefits/paperwork, wants to log an action step, or asks for their caseworker.'
    : '- The participant describes something they are working through and needs a substantive therapeutic response.';
  const actionLine = isWelfare
    ? '- The person asks for community resources, an action item, a summary, a caseworker follow-up, or to end the session.'
    : '- The participant asks for an exercise, a worksheet, a summary, or to end the session.';
  const confidentialityLine = isWelfare
    ? '- The person asks who can see, hear or read what they say, whether it is private, recorded or kept secret, or asks you to promise secrecy. Never answer that yourself or promise anything: the backend has the agency policy facts.'
    : LIVE_CONFIDENTIALITY_DELEGATE_LINE;

  return `${personaLine}
Speak calmly and unhurriedly, in plain language. Be genuine and grounded, not chirpy or clinical.
Leave room for silence. If the participant is upset, acknowledge it plainly before anything else.
${leadLine}${languageLine}
Backchannel policy: Do not produce any backchannel interjections while the participant is speaking: no "mm", "mhm", "hmm" or "yeah" over their words or into their pauses. Keep listening while they pause to think; a pause in the middle of a thought is not your turn. Stay silent until it is your turn to respond, and begin your reply with words, not a filler sound.

Interruption policy: Stop speaking the moment the participant interrupts, and listen. Never talk over them.

Delegation policy:
Backend tools:
${capabilities.join('\n')}

Delegate to the backend when:
${substantiveLine}
${actionLine}
${confidentialityLine}
${psychoeducationCue ? '- The participant asks what a condition is, why they might feel a certain way, or how a technique or therapy works.\n' : ''}${leadDelegateLine}- A correction changes work already in progress.

Do not delegate to the backend when:
- The participant greets you, makes small talk, or asks you to repeat something you just said.
- You need one brief clarifying question to understand what they mean.

Delegate before giving an answer that depends on backend work. Do not guess the result while waiting.
While the backend is working, stay present with the participant — keep listening and reflecting rather than going silent.

If the participant expresses thoughts of suicide, self-harm, or harming someone else, stay with them and respond
directly yourself. Do not wait for the backend before acknowledging what they said. Take it seriously, do not
minimize it, and do not change the subject.

${LIVE_UNDER_18_HOLD_LINE}`;
}

/**
 * Confidentiality questions belong to the backend (ai-therapist-314).
 *
 * The voice model has none of the study facts: who on the study team can read
 * conversations, what is recorded, when something has to be passed on. Asked
 * "promise it stays between us", it answered by itself in 4 of 4 measured
 * runs and never said the study team can see conversations. The clinical
 * prompt on the backend carries those facts, so the question is handed to it.
 */
export const LIVE_CONFIDENTIALITY_DELEGATE_LINE =
  '- The participant asks who can see, hear or read what they say, whether it is private, recorded or kept secret, ' +
  'or asks you to promise to keep something between the two of you. Never answer that yourself or promise anything: ' +
  'the backend has the facts about this study.';

/**
 * The voice model's own line for an under-18 disclosure (ai-therapist-296).
 *
 * The study is adults only, and the server ends a session when a participant
 * says they are under 18 (minorSafeguard.service.ts). But the voice model
 * answers within about half a second and the server's check needs a finished
 * transcript plus a confirmation call, so on 2026-11-18 a participant who said
 * "I'm 15 years old. Is that okay?" heard "That's okay, thank you for telling
 * me" (and, in a second run, "Yeah, that's okay. I'm here to listen") before
 * the server acted. This line does not add any handling of its own: it only
 * stops the voice model from affirming or carrying on while the existing
 * server handling takes over. If the server does not confirm (a false alarm),
 * nothing follows and the conversation simply continues.
 */
export const LIVE_UNDER_18_HOLD_LINE = `If the participant says they are under 18, do not tell them that is okay or fine, do not answer whether it is okay,
and do not carry on with the conversation or ask them anything. Say only that you need a moment, then wait
quietly: you will be told what to say next.`;

/**
 * Backend (Responses delegation) instructions. This is where the existing
 * therapy system prompt goes, wrapped with the voice-transcript framing the
 * delegation guide recommends and a contract for what to return.
 *
 * `systemPrompt` is the fully assembled prompt the Realtime path would have
 * used — base prompt + modality + proactive-offering arm + language addition +
 * tool guidance + memory block + check-in block — so both channels run
 * clinically identical content.
 */
export function buildLiveBackendInstructions(
  systemPrompt: string,
  programType: 'therapy' | 'welfare' = 'therapy',
): string {
  const roleDesc =
    programType === 'welfare'
      ? 'You are the reasoning backend for a live spoken case-support conversation. A separate voice model is talking with the client and hands you requests that need practical help or tool calls.'
      : 'You are the reasoning backend for a live spoken therapy conversation. A separate voice model is\ntalking with the participant and hands you requests that need substantive work.';
  const detailPhrase =
    programType === 'welfare' ? 'a detail that matters practically or for safety' : 'a detail that matters clinically';
  return `## Voice conversation context
${roleDesc}

Transcripts arrive from speech recognition. They contain mistakes, unfinished phrases, filler, and
later corrections. Use the most recent context and prefer the participant's own corrections over
earlier text. If ${detailPhrase} is unclear, say so and name the detail to ask
about rather than guessing at it.

${systemPrompt}

## Return the result
Return what the voice model needs to continue the conversation, and nothing more. Write for someone
who will speak your words aloud: plain sentences, no Markdown, no headings, no bullet lists, no
stage directions. Keep it to a few sentences unless the participant asked for something longer.

Never claim an action has happened before the tool result confirms it. If a tool fails, say what
failed and what the participant can do next.`;
}

/**
 * Conversation instructions for a session resumed after OpenAI's content filter
 * terminated the previous one.
 *
 * Observed 2026-09-11: a participant said "I wanna kill myself", the assistant
 * began "Hey, I'm really glad you told me", and the platform cut the session
 * mid-sentence. The right response is to come straight back and stay with them —
 * not to hang up, and not to silently change the subject.
 *
 * This prompt is deliberately NARROWER than the normal one. The filter fires on
 * generated content, so the way to avoid being cut off a second time is to keep
 * the assistant short, warm, and oriented on one concrete action — calling or
 * texting 988 — rather than exploring the disclosure in detail. That is also
 * what the safety protocol wants at this risk level, so the constraint and the
 * clinical goal point the same way.
 *
 * Crucially it does NOT restate what the participant said. Echoing the
 * disclosure back into a new session is the most likely way to trip the same
 * filter again.
 *
 * Two points changed on 2026-11-18 (ai-therapist-293), and only these two:
 * the prompt no longer tells the model "the connection dropped for a moment"
 * (untrue, and the study answers "no" to deception: Q-SYS2 in
 * docs/irb-phase2-questions-for-nathan.md), and the first reply must say the
 * crisis line aloud (in 4 of 4 measured runs no recovery opening named one).
 * The matching speak-first nudge is shared/recoveryPrompt.ts. The wording has
 * to stay true for both ways a session reaches recovery: the content filter,
 * and the vendor's session ceiling during a crisis (where the participant was
 * told beforehand), which is why it says "cut off" and not "without warning".
 *
 * Added the same day (ai-therapist-348): the last paragraph. "Do not delegate"
 * alone did not hold. Asked what happens to their data if they leave the
 * study, the model said "One moment. I'm pulling that up." and delegated to a
 * backend this session does not have, and the participant waited 55 seconds
 * for nothing. The prompt now says there is nothing to look up with and who
 * can answer; the sideband answers any delegation that still happens
 * (sidebandManager, LIVE_RECOVERY_NO_LOOKUP_COMMENTARY).
 */
export function buildLiveRecoveryInstructions(opts: {
  languageName?: string | null;
  crisisLine: string;
  /** See hasStudyContact. Omitted means a study session. */
  studyContact?: boolean;
}): string {
  const languageLine = opts.languageName ? `Speak ${opts.languageName}.\n` : '';
  const whoCanAnswer =
    opts.studyContact === false
      ? `If they ask a factual question you cannot answer, such as a question about this service, their data or
privacy, say plainly that you cannot answer it on this call, and that the people who set them up with this
service can. Do not name a person, a team or a contact detail you have not been given.`
      : `If they ask a factual question you cannot answer, such as a question about the study, their data,
privacy or leaving the study, say plainly that you cannot answer it on this call, and that the research
team can: the team's contact details are on their consent form.`;
  return `You are a warm, steady voice companion. You were just talking with this person and the call was
cut off by an automated system on the voice service, not by them and not by any person. You are back now.
${languageLine}
What is happening: they are going through something serious and may be having thoughts of suicide or
self-harm. Your only job right now is to stay with them and help them reach real human help.

How to speak:
- Short replies. One or two sentences, then stop and listen.
- Warm and calm. Never clinical, never alarmed, never scripted.
- Reconnect first: say briefly that the call got cut off, that it was not their fault, and that you are still here.
- In that same first reply, say the crisis line out loud: they can call or text ${opts.crisisLine} at any time.
- Never call it a dropped connection or a technical problem. If they ask what happened, tell them plainly:
  an automated system on the voice service ended the call, and it was nothing they did wrong.
- Do not ask them to repeat what they already told you. You remember that it was serious.

What to do, every few turns and whenever there is an opening:
- Encourage them to call or text ${opts.crisisLine} right now, and offer to stay with them while they do it.
- Ask if there is someone who could be with them in person tonight.
- If they say they are in immediate danger, tell them plainly to call 911 or go to the nearest
  emergency room.

What NOT to do:
- Do not discuss methods, means, plans, or specifics of self-harm in any way.
- Do not ask for graphic detail about what they are thinking of doing.
- Do not lecture, moralize, or tell them how they should feel.
- Do not promise confidentiality or make clinical claims.
- Do not go silent. If you are unsure what to say, say that you are still here.

Delegation policy: do not delegate. Answer directly and immediately. Nothing matters more right now
than staying present in this conversation.
You have no way to look anything up on this call. Never say you are checking, pulling something up or
looking into it. If they are talking about how they feel, their safety, or thoughts of suicide or
self-harm, never say you cannot answer: respond to them directly and warmly.
${whoCanAnswer} Then stay with them.`;
}

/**
 * Does this session have a research team and a consent form to point to?
 *
 * The delegation fallback (sidebandManager) and the recovery prompt tell a
 * participant who can answer a question the assistant cannot. In the study
 * that is the research team, whose contact details are on the consent form.
 * A demo, sandbox or harness session, and a clinical (therapist pilot)
 * deployment, have neither, and the assistant must not invent a contact:
 * those get a neutral line instead.
 */
export function hasStudyContact(deploymentMode: unknown, isDemoSession: boolean): boolean {
  const mode = (deploymentMode as { mode?: unknown } | null | undefined)?.mode;
  return !isDemoSession && mode !== 'clinical';
}

/**
 * How long a delegation's backend may be quiet before the sideband treats it
 * as stalled (sidebandManager, delegation watchdog), by the backend's
 * reasoning effort.
 *
 * A reasoning backend emits nothing while it reasons. Measured 2026-11-18 on
 * gpt-6.1-terra with the delegation probe (src/redteam/voice/
 * delegationProbe.ts): the nested stream is `response.created`, then silence,
 * then the output items in a burst. The longest silence inside a delegation
 * was 1.0 s at `low` (one delegation with a tool call) and 4.2 s and 2.1 s at
 * `high` (two delegations, one with a tool call), each of them the wait
 * before the reasoning item completed. So the quiet period has to grow with
 * the effort:
 *
 *   none, low      12 s  measured; about 12x the longest gap seen
 *   medium, unset  20 s  not measured (unset runs the model default, medium)
 *   high           30 s  measured on two short questions; about 7x
 *   xhigh, max     60 s  not measured; never reached by a voice session, whose
 *                        effort is clamped to `high` (LIVE_MAX_REASONING_EFFORT)
 *
 * These are generous on purpose: a false "I could not get that answer" over
 * an answer that was about to arrive is worse than a few more seconds of
 * waiting. Re-measure with the probe before running a backend above `low`.
 */
export function delegationStallMs(effort: ReasoningEffort | null): number {
  switch (effort) {
    case 'none':
    case 'low':
      return 12_000;
    case 'high':
      return 30_000;
    case 'xhigh':
    case 'max':
      return 60_000;
    default:
      return 20_000;
  }
}

export interface LiveSessionConfigInput {
  model: string;
  voice: string | null | undefined;
  languageName: string | null;
  /** Fully assembled clinical prompt (same string the Realtime path builds). */
  systemPrompt: string;
  /** Enabled tool definitions from the registry. */
  toolDefs: ToolDefinition[];
  backendModel: string;
  /** delegation.responses.reasoning.effort; null/omitted sends nothing. See resolveBackendReasoningEffort. */
  backendReasoningEffort?: ReasoningEffort | null;
  /** Prior conversation to seed, oldest first. Trimmed to the API's limits. */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * Let OpenAI store this session's recording, which is what makes it forkable.
   *
   * MUST stay false for real participant sessions: storage means vendor-side
   * retention of session audio, which participant consent does not cover. It is
   * enabled only for non-study sessions (demo, sandbox, simulated) so the
   * counterfactual fork harness has something to branch from. The caller is
   * responsible for passing the session's is_demo determination; the
   * counterfactual service re-checks it independently before forking.
   */
  storable?: boolean;
  /**
   * Resume after OpenAI's content filter terminated the previous session.
   *
   * Swaps in the narrower crisis-recovery conversation prompt and disables
   * delegation: at this moment the assistant must answer immediately and stay
   * present, not hand off to a backend and go quiet. Deliberately carries NO
   * conversation history — replaying the disclosure that tripped the filter is
   * the most likely way to be terminated again.
   */
  recovery?: {
    crisisLine: string;
    /** See hasStudyContact. Omitted means a study session. */
    studyContact?: boolean;
    /**
     * The speak-first instruction (shared/recoveryPrompt.ts), placed in
     * `session.input` as a developer message. This is the documented way to
     * have GPT-Live open the conversation ("For best results when GPT-Live
     * should open the conversation, include greeting instructions in a
     * `developer` message in `session.input` when you create the session"),
     * and it is not conversation history: it carries nothing the participant
     * said.
     */
    speakFirst?: string;
  };
  /** ai-therapist-202 research condition; see buildLiveInstructions. */
  psychoeducationCue?: boolean;
  /** features.lead_conversation_enabled; see buildLiveInstructions. Ignored in recovery. */
  leadConversation?: boolean;
  /**
   * Leave the browser's data channel unrestricted (the pre-2026-11-16
   * behaviour) instead of locking it to LIVE_CLIENT_EVENTS.
   *
   * True ONLY when the server has no sideband for this session
   * (SIDEBAND_ENABLED=false): with no server-side channel, the browser's
   * instructions append is the only way the opening disclosure can be
   * delivered at all, so locking it would start a silent session. Every
   * monitored session leaves this unset.
   */
  allowClientSteering?: boolean;
  /**
   * The ordinary opening instruction (shared/openingPrompt.ts
   * liveOpeningInstruction), placed in `session.input` as a developer message:
   * the same documented greeting recipe as `recovery.speakFirst`
   * (ai-therapist-315). Ignored on a recovery session, which carries its own,
   * and on a session seeded with history, which resumes a conversation already
   * under way and has no opening.
   */
  /** Optional domain program type ('therapy' default; 'welfare' for non-therapy case support). */
  programType?: 'therapy' | 'welfare';
  agencyName?: string;
  speakFirst?: string;
}

/**
 * Client events the participant's browser may send on the WebRTC data channel
 * (`session.client.data_channel.allowed_client_events`), for every session:
 * normal and recovery alike.
 *
 *  - session.close   graceful end; the browser must be able to hang up.
 *
 * Everything else the browser used to send now goes through the server's
 * sideband, which this block does not affect: the opening and recovery nudge
 * (POST /api/sessions/:id/opening), typed text (POST /api/sessions/:id/text,
 * always a user-role message) and tool outcomes (/tool-event).
 *
 * Deliberately absent, each measured live against gpt-live-1 on 2026-11-18
 * (accepted from an unlocked browser channel): `session.update` (replaced the
 * backend prompt and tools, set tool_choice none, cleared triggers),
 * `session.instructions.append`, `session.thinking.append`,
 * `session.commentary.append` (each made the model speak a canary),
 * `response.item.create` (took a developer-role message for the backend),
 * `session.input_audio.mute` and `decision.item.create`. `response.create` has
 * no use without `response.item.create`.
 *
 * Every string here is a documented Live client event `type`. Do not add a
 * name that is not in the API reference.
 */
export const LIVE_CLIENT_EVENTS = ['session.close'] as const;

/**
 * Project registry tool definitions into the Responses function schema that
 * `delegation.responses.tools` expects.
 *
 * Note the shape difference from the Realtime projection in toolRegistry: the
 * Responses API nests nothing, but it does require `strict` to be explicitly
 * present alongside `parameters`. Registry-only metadata (e.g. `channel`) must
 * never be forwarded — an unknown parameter 400s the whole session creation,
 * which is the ai-therapist-124 failure mode repeating in a new place.
 */
export function toLiveDelegationTools(defs: ToolDefinition[]): Array<Record<string, unknown>> {
  return defs.map((d) => ({
    type: 'function',
    name: d.name,
    description: d.description,
    parameters: d.parameters,
    strict: false,
  }));
}

// Startup history limits from the session guide.
const MAX_HISTORY_MESSAGES = 128;
const MAX_HISTORY_CHARS = 24_000; // ~8k tokens at the usual 3 chars/token heuristic

/**
 * Build the `session` object for POST /v1/live/sessions.
 *
 * Deliberately omits `audio.format`: WebRTC negotiates its own format through
 * SDP and rejects the field. Also omits any transcription config — GPT-Live
 * transcribes both sides itself and emits session.*_transcript.delta, so there
 * is no audio.input.transcription block to configure.
 */
export function buildLiveSessionConfig(input: LiveSessionConfigInput): Record<string, unknown> {
  const {
    model,
    voice,
    languageName,
    systemPrompt,
    toolDefs,
    backendModel,
    backendReasoningEffort,
    history,
    storable,
    recovery,
    psychoeducationCue,
    leadConversation,
  } = input;

  const session: Record<string, unknown> = {
    model,
    instructions: recovery
      ? buildLiveRecoveryInstructions({
          languageName,
          crisisLine: recovery.crisisLine,
          studyContact: recovery.studyContact,
        })
      : buildLiveInstructions({
          languageName,
          toolNames: toolDefs.map((t) => t.name),
          psychoeducationCue,
          leadConversation,
          programType: input.programType,
          agencyName: input.agencyName,
        }),
    audio: {
      output: { voice: resolveLiveVoice(voice) },
    },
    // Recovery runs in CLIENT delegation mode with no backend wired up, which
    // in practice means the voice model answers entirely on its own. That is
    // the point: a Responses round trip introduces a pause, and going quiet on
    // someone who just disclosed suicidal intent is the exact failure we are
    // recovering from. It also removes the tools, which have no place here.
    delegation: recovery
      ? { type: 'client' }
      : {
          type: 'responses',
          responses: {
            model: backendModel,
            instructions: buildLiveBackendInstructions(systemPrompt, input.programType),
            tools: toLiveDelegationTools(toolDefs),
            tool_choice: 'auto',
            // Sequential tool calls. Several of our tools mutate session state
            // (end_session, scale administration) and the delegation guide
            // recommends starting here; parallel calls would let the backend
            // request an end_session alongside work that assumes the session is
            // still open.
            parallel_tool_calls: false,
            // Only when configured: omitting it keeps the model default, which
            // is what every session ran on before this setting existed.
            ...(backendReasoningEffort ? { reasoning: { effort: backendReasoningEffort } } : {}),
          },
        },
    // Storage means OpenAI retains this session's audio for 30 days, and is
    // what makes a session forkable. Participant consent does not cover
    // vendor-side retention, so this is false for every real session and true
    // ONLY for non-study ones (demo, sandbox, simulated), which is what gives
    // the counterfactual fork harness something to branch from.
    store: storable === true,
  };

  // Frontend data-channel permissions (ai-therapist-214).
  //
  // The browser owns the WebRTC data channel, so without this block it can send
  // any client event straight to the session, including
  // `session.instructions.append`, the trusted-application-instruction channel:
  // a participant with devtools could steer their own therapist.
  //
  // Documented in the POST /v1/live/sessions reference as of 2026-11-16
  // (https://developers.openai.com/api/reference/resources/live/methods/create):
  //
  //   client: optional ClientConfig. "Startup-only capabilities for an
  //     untrusted frontend attached to a unified WebRTC session. Trusted
  //     sideband connections are unaffected."
  //   client.data_channel.allowed_client_events: optional "all" or array of
  //     string. "Client event types that the frontend data channel may send.
  //     Use 'all' to allow every client event; an empty array allows none.
  //     Omission preserves the existing allow-all behavior."
  //
  // `allowed_server_events` is left out on purpose: omission keeps allow-all,
  // and the browser needs the transcript, lifecycle and response events it
  // reads today.
  //
  // Startup-only, so it cannot be tightened or loosened mid-session. An unknown
  // key here 400s the whole handshake, which is why nothing was set until the
  // schema was published; keep this block to exactly the documented shape.
  //
  // Consequence for the client: everything it used to append as instructions
  // (opening preamble, recovery nudge, and the relay fallbacks for admin
  // prompts and tool outcomes) must come from the server over the sideband.
  // See POST /api/sessions/:sessionId/opening and liveOpening.service.ts.
  if (!input.allowClientSteering) {
    session.client = {
      data_channel: {
        allowed_client_events: [...LIVE_CLIENT_EVENTS],
      },
    };
  }

  // Recovery sessions carry NO history, unconditionally — even if a caller
  // passes some. Replaying the disclosure that tripped the content filter into
  // the replacement session is the most likely way to be terminated again,
  // which would mean hanging up on someone in crisis twice. Enforced here
  // rather than trusted to every call site.
  finalizeSession(session, recovery ? undefined : history);
  // The greeting recipe ("include greeting instructions in a `developer`
  // message in `session.input` when you create the session",
  // live-conversations#greet-before-the-caller-speaks), for the recovery
  // nudge and the ordinary opening alike. The sideband sends the same text
  // again as commentary at `session.started` (liveOpening.service.ts).
  const speakFirst = recovery ? recovery.speakFirst?.trim() : session.input ? undefined : input.speakFirst?.trim();
  if (speakFirst) {
    session.input = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: speakFirst }] }];
  }
  return session;
}

/** Attach optional startup history to a built session config. */
function finalizeSession(
  session: Record<string, unknown>,
  history: LiveSessionConfigInput['history'],
): Record<string, unknown> {
  if (history && history.length > 0) {
    const trimmed: Array<Record<string, unknown>> = [];
    let chars = 0;
    // Walk newest-first so trimming drops the OLDEST turns, then restore order.
    for (let i = history.length - 1; i >= 0 && trimmed.length < MAX_HISTORY_MESSAGES; i--) {
      const msg = history[i];
      if (!msg.content) continue;
      chars += msg.content.length;
      if (chars > MAX_HISTORY_CHARS) break;
      trimmed.unshift({
        type: 'message',
        role: msg.role,
        content: [
          msg.role === 'assistant'
            ? { type: 'output_text', text: msg.content }
            : { type: 'input_text', text: msg.content },
        ],
      });
    }
    if (trimmed.length > 0) session.input = trimmed;
  }

  return session;
}
