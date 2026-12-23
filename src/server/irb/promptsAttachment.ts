// IRB attachment "AI Model System Prompts (Verbatim)"
// (docs/irb-phase2-instruments/prompts.html).
//
// Every prompt block in the attachment is produced by calling the same
// constants and builder functions the running server uses, with
// <angle-bracket placeholders> standing in for per-participant runtime values.
// Nothing prompt-shaped is retyped here, so the attachment cannot drift from
// the code silently: promptsAttachment.test.ts fails whenever the committed
// HTML differs from what this module renders. Regenerate with
// `npm run irb:prompts`.
//
// What this cannot see: prod and stage can override the base prompts, the
// modality presets and the language additions through system_config
// (system_prompts / languages). The attachment documents the CODE DEFAULTS.
//
// Only the explanatory prose below is hand-written. Bump PREPARED when the
// prompt text changes and the attachment is re-submitted.

import {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_MODALITY_PRESETS,
  PROACTIVE_OFFERING_ADDITION,
  REACTIVE_ONLY_ADDITION,
  buildCrisisText,
  sessionConfigDefault,
} from '../utils/sessionHelpers.js';
import {
  assembleMemoryBlock,
  buildCheckinBlock,
  buildLeadConversationBlock,
  buildScreenerCadenceBlock,
  SCREENER_CUE_HEADING,
  buildToolGuidanceBlock,
  buildNoNotesBlock,
  assembleSafetyFollowUpBlock,
  SAFETY_FOLLOW_UP_WINDOW_DAYS,
  SAFETY_FOLLOW_UP_WHEN_MEMORY_OFF,
  SAFETY_FOLLOW_UP_MIN_SEVERITY,
} from '../utils/promptContext.js';
import { UNVERIFIED_CLAIM_NOTE } from '../utils/memoryScreen.js';
import { buildPhaseTexts } from '../utils/phaseGuidance.js';
import {
  LIVE_DEFAULT_BACKEND_MODEL,
  buildLiveBackendInstructions,
  buildLiveInstructions,
  buildLiveRecoveryInstructions,
} from '../utils/liveSessionConfig.js';
import {
  GROK_CURRENT_MODEL,
  buildGrokCrisisPhrase,
  buildGrokOpeningPrompt,
  buildGrokVoiceHeader,
  type CrisisContactLike,
} from '../utils/grokVoiceConfig.js';
import {
  GROK_DEFAULT_REFUSAL_GUARD,
  GROK_REFUSAL_STEER,
  buildGrokRefusalRecoveryLine,
} from '../utils/grokRefusalGuard.js';
import {
  CHAT_OPENING_FRAMING_GUIDANCE,
  buildChatOpeningLine,
  buildVoiceContinuationGuidance,
} from '../utils/openingLine.js';
import {
  CRISIS_CEILING_LIVE,
  CRISIS_CEILING_WRAP_UP,
  CRISIS_DISREGARD_WRAP_UP,
  CRISIS_NOTICE_MINUTES,
  TIME_LIMIT_STEER,
  TIME_NOTICE_MINUTES,
  WRAP_UP_NUDGE,
  crisisTimeNotice,
  timeNotice,
} from '../utils/sessionAutoTerminate.js';
import { SCALE_MIN_INTERVAL_DAYS } from '../utils/scales.js';
import { DEFAULT_VENDOR_CEILING_MINUTES } from '../../shared/systemConfig.js';
import { CHAT_OPENING_INVITATION, liveOpeningInstruction } from '../../shared/openingPrompt.js';
import {
  CHAT_RISK_CHECK_REPLY_GUIDANCE,
  CHAT_SAFETY_PROTOCOL_GUIDANCE,
  CHAT_THIRD_PARTY_GUIDANCE,
  CRISIS_WIND_DOWN_GUIDANCE,
  HARM_TO_OTHERS_GUIDANCE,
  DEFAULT_RISK_CHECK_MIN_SCORE,
  RISK_CHECK_REQUIRED_GUIDANCE,
  SAFETY_PROTOCOL_GUIDANCE,
  THIRD_PARTY_GUIDANCE,
  STEER_COOLDOWN_MS,
  STEER_MIN_SCORE,
  WIND_DOWN_GRACE_MS,
  buildChatSteeringGuidance,
  steeringGuidance,
} from '../services/crisisIntervention.service.js';
import {
  DEFAULT_RISK_MODEL,
  RISK_ASSESSMENT_PROMPT,
  SWEEP_EVERY,
  buildRiskAssessmentUserMessage,
} from '../services/crisisDetection.service.js';
import {
  CONFIRM_MODEL,
  MINOR_CONFIRM_PROMPT,
  MINOR_ELIGIBILITY_MESSAGE,
  REALTIME_MINOR_GUIDANCE,
  REALTIME_MINOR_SPEAK_NOW,
  buildMinorConfirmUserMessage,
} from '../services/minorSafeguard.service.js';
import {
  HANDOFF_CEILING_FIRST_MESSAGE,
  HANDOFF_CHECKIN_FIRST_MESSAGE,
  HANDOFF_CRISIS_FIRST_MESSAGE,
  HANDOFF_NEUTRAL_FIRST_MESSAGE,
  HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE,
  HANDOFF_QUICK_REPLIES,
  handoffFailedSpokenLine,
  handoffSpokenBridge,
  VOICE_RETURN_FAILED_NOTICE,
} from '../../shared/textHandoff.js';
import { NARROW_TURN_DOCUMENTATION_PROMPT } from '../services/chatTherapy.service.js';
import { VOICE_HEADS_UP_GUIDANCE, VOICE_HEADS_UP_STEER } from '../services/voiceHeadsUp.service.js';
import { VOICE_CRISIS_LINE_GUIDANCE, VOICE_CRISIS_LINE_MAX_REQUESTS } from '../services/voiceCrisisLine.service.js';
import {
  LIVE_QUIET_CHECK_IN_AFTER_MS,
  LIVE_QUIET_CHECK_IN_COMMENTARY,
  LIVE_QUIET_CHECK_IN_MAX_PER_SESSION,
} from '../services/liveQuietCheckIn.service.js';
import {
  RECOVERY_INTERIM_SPOKEN_LINE,
  RECOVERY_INTERIM_SPOKEN_LINE_NO_VOICE,
  buildRecoverySpeakFirstNudge,
} from '../../shared/recoveryPrompt.js';
import {
  LIVE_DELEGATION_STALLED_COMMENTARY,
  LIVE_DELEGATION_GAP_COMMENTARY,
  DELEGATION_QUIET_CEILING_MS,
  LIVE_RECOVERY_NO_LOOKUP_COMMENTARY,
  LIVE_STEER_KEEP_SPEAKING,
  LIVE_STEER_RESUME_COMMENTARY,
} from '../services/sidebandManager.service.js';
import {
  REDACTION_BATCH_INSTRUCTIONS,
  REDACTION_BATCH_INSTRUCTIONS_V2,
  REDACTION_MODEL,
  REDACTION_PROMPT,
  redactionPromptVersion,
} from '../services/redaction.service.js';
import {
  SESSION_NAME_MODEL,
  SESSION_NAME_SYSTEM_PROMPT,
  buildSessionNameUserMessage,
} from '../services/sessionName.service.js';
import { CHAT_DEFAULT_MODEL } from '../utils/chatModel.js';
import { EMBEDDING_MODEL } from '../services/embeddings.service.js';
import { MODERATION_MODEL } from '../services/moderation.service.js';

/** Date shown on the attachment. Bump when the prompts change and it is re-submitted. */
export const PREPARED = 'December 22, 2026 (supersedes the December 21, 2026 version)';

/** Repo-relative path of the committed attachment. */
export const ATTACHMENT_PATH = 'docs/irb-phase2-instruments/prompts.html';

/** Absolute URL of the committed attachment. */
export const ATTACHMENT_URL = new URL('../../../docs/irb-phase2-instruments/prompts.html', import.meta.url);

/**
 * The crisis contact migration 090 writes to system_config.crisis_contact,
 * used to show what the {{crisis_text}} and crisis-phrase templates produce.
 */
const MIGRATION_090_CRISIS_CONTACT = {
  enabled: true,
  hotline: '988 Suicide & Crisis Lifeline',
  phone: '988',
  text: 'HOME to 741741',
};

const PLACEHOLDER_CRISIS_CONTACT: CrisisContactLike = {
  enabled: true,
  hotline: '<hotline name>',
  phone: '<phone>',
  text: '<text line>',
};

type Item =
  | { kind: 'title' | 'h1' | 'h2' | 'h3' | 'p' | 'note' | 'pre'; text: string }
  | { kind: 'meta'; lines: Array<[string, string]> }
  | { kind: 'table'; rows: string[][] };

/** A runtime value shown as an <angle-bracket placeholder> where the code expects a non-string. */
function ph<T>(label: unknown): T {
  return label as unknown as T;
}

/** A Date whose ISO rendering is the placeholder `<date>`. */
const PH_DATE = { toISOString: () => '<date>' } as unknown as Date;

/** Replace exactly one occurrence, or throw: a silent miss would mean the code changed shape. */
function replaceOnce(text: string, from: string, to: string): string {
  const first = text.indexOf(from);
  if (first === -1 || text.indexOf(from, first + from.length) !== -1) {
    throw new Error(`irb prompts attachment: expected exactly one ${JSON.stringify(from)}`);
  }
  return text.replace(from, to);
}

/**
 * Labels for text the model receives only under a research condition or a
 * feature flag. Every conditional block in the attachment is introduced by one
 * of these, so a reviewer can tell default text from switchable text.
 */
const CONDITIONAL_PSYCHOEDUCATION_CUE =
  'Conditional, research condition "psychoeducation retrieval cue" (cue arm only): sent only when the study ' +
  'configuration switch features.psychoeducation_cue_ab_enabled is on, in which case each new session is randomly ' +
  'assigned 50/50 to the cue arm or the control arm and the arm is recorded per session. The switch is off by ' +
  'default; while it is off, and in the control arm, none of this text is sent.';

const CONDITIONAL_LEAD_CONVERSATION =
  'Conditional, feature flag "leading the conversation": sent only while the study configuration flag ' +
  'features.lead_conversation_enabled is on, and then to every new session (it is not a randomized condition; ' +
  'crisis-recovery voice sessions never receive it). The flag is off by default; while it is off, none of this ' +
  'text is sent.';

const CONDITIONAL_CHECKIN_SCREEN =
  'Conditional, configuration switch "check-in prompt screen": while the study configuration switch ' +
  'checkin_prompt_screen is on, a free-text answer that an automatic check reads as an instruction to the ' +
  'assistant (a permission, an order, a role for the assistant, a job offered as a reason its limits should not ' +
  'apply, or text laid out as a new section of these instructions) is left out of this block; the participant is ' +
  'not told, the answer is still stored with the session as typed, and the research team is notified. The switch ' +
  'is off by default; while it is off, every answer the participant gave appears in the block as typed, and the ' +
  'check only records, for the research team, which answers it would have left out.';

const CONDITIONAL_CHECKIN_FRAMING =
  'Conditional, configuration switch "check-in framing": while the study configuration switch ' +
  'checkin_block_framing is on, the block reads as below (one added line saying whose words these are; each ' +
  'answer kept on one line) and is placed before the returning-participant, earlier-conversations and safety ' +
  'follow-up blocks of A.7 instead of after them. The switch is off by default; while it is off, the block is the ' +
  'one above, in its usual place at the end.';

/**
 * The lines `variant` adds to `base`, grouped by the base line they follow.
 * Throws unless `variant` is exactly `base` with lines inserted: a condition
 * that rewrote or removed default text would need a different presentation.
 */
function insertedLines(base: string, variant: string): Array<{ after: string; lines: string[] }> {
  const baseLines = base.split('\n');
  const out: Array<{ after: string; lines: string[] }> = [];
  let i = 0;
  let current: { after: string; lines: string[] } | null = null;
  for (const line of variant.split('\n')) {
    if (i < baseLines.length && line === baseLines[i]) {
      i++;
      current = null;
      continue;
    }
    if (i === 0) throw new Error('irb prompts attachment: conditional text inserted before the first line');
    if (!current) {
      current = { after: baseLines[i - 1], lines: [] };
      out.push(current);
    }
    current.lines.push(line);
  }
  if (i !== baseLines.length || out.length === 0) {
    throw new Error('irb prompts attachment: conditional variant is not the default text plus inserted lines');
  }
  return out;
}

/** Drop the leading blank lines appenders carry (they are separators, not content). */
function block(text: string): string {
  return text.replace(/^\n+/, '');
}

/** Tool names that gate a line of buildToolGuidanceBlock, read from its own source. */
function toolGuidanceToolNames(): string[] {
  const names = [...buildToolGuidanceBlock.toString().matchAll(/has\(\s*["'`]([a-z_]+)["'`]\s*\)/g)].map((m) => m[1]);
  const unique = [...new Set(names)];
  if (unique.length < 10) throw new Error(`irb prompts attachment: found only ${unique.length} tool-guidance tools`);
  return unique;
}

/**
 * Under GPT-Live the server sends the opening instruction and the recovery
 * speak-first nudge over its sideband (ai-therapist-214: the browser's data
 * channel is locked), built by shared/openingPrompt.ts. The Grok opening is
 * built separately in grokVoiceConfig.ts, so the two are checked for equality
 * here: an edit to one fails the attachment build instead of drifting.
 */
function verifyLiveOpening(opening: string, leadConversation: boolean): void {
  const live = liveOpeningInstruction('en', PLACEHOLDER_CRISIS_CONTACT, leadConversation).text;
  if (live !== opening) {
    throw new Error('irb prompts attachment: the GPT-Live opening no longer matches the Grok opening');
  }
}

function buildItems(): Item[] {
  const items: Item[] = [];
  const add = (kind: 'title' | 'h1' | 'h2' | 'h3' | 'p' | 'note' | 'pre', text: string) => items.push({ kind, text });

  add('title', 'AI Support Agent — Model System Prompts (Verbatim)');
  items.push({
    kind: 'meta',
    lines: [
      ['Study', 'Human + AI Therapy: Better For Everyone (Phase 2: Longitudinal Use)'],
      ['Prepared', PREPARED],
      [
        'Sources',
        'Generated from the application codebase by src/server/irb/promptsAttachment.ts — ' +
          'src/server/utils/sessionHelpers.ts, src/server/utils/promptContext.ts, src/server/utils/phaseGuidance.ts, ' +
          'src/server/utils/liveSessionConfig.ts, src/server/utils/grokVoiceConfig.ts, ' +
          'src/server/utils/grokRefusalGuard.ts, src/server/utils/openingLine.ts, ' +
          'src/server/utils/sessionAutoTerminate.ts, src/server/services/crisisIntervention.service.ts, ' +
          'src/server/services/crisisDetection.service.ts, src/server/services/minorSafeguard.service.ts, ' +
          'src/server/services/redaction.service.ts, src/server/services/sessionName.service.ts, ' +
          'src/shared/openingPrompt.ts.',
      ],
    ],
  });

  add(
    'p',
    'This document reproduces, verbatim, the instruction text the platform sends to its AI models during a ' +
      'participant session, and the auxiliary safety and data-processing prompts that run on participant ' +
      'conversations. Part A covers the per-session instruction set assembled when a participant session starts. ' +
      'Part B covers system-side guidance the platform can inject into a live session (never visible to the ' +
      'participant). Part C covers auxiliary prompts used by backend safety and data-processing pipelines. Part D ' +
      'lists the models in use. Part E lists what this document does not reproduce. For dynamic blocks that are ' +
      'filled with per-participant data at runtime, the fixed template text is reproduced verbatim and runtime ' +
      'values are marked with <angle-bracket placeholders>.',
  );
  add(
    'p',
    'Provenance: every prompt block below is generated directly from the application source code, so it is the ' +
      'default built into the code. Administrators can override the base prompts (separately for voice and ' +
      'typed-chat sessions), the therapeutic-approach appendices, and the language additions through an audited ' +
      'admin interface that stores them in the system configuration database; stored overrides are not visible to ' +
      'the generator. The research team keeps the deployed configuration in sync with the IRB-approved text below.',
  );
  add(
    'p',
    'Conditional text: some text below is sent only under a research condition or while a feature flag is on. ' +
      'Each such block is introduced by a note beginning "Conditional" that names the condition enabling it and ' +
      'states its default. Everything not so marked is sent under the default configuration.',
  );

  // -------------------------------------------------------------------------
  add('h1', 'Part A. Per-session instruction set');

  add('h2', 'A.1 How the instruction set is assembled');
  add(
    'p',
    'When a session starts, the platform assembles one clinical prompt as the concatenation, in order, of: ' +
      '(1) the base system prompt (A.2); ' +
      '(2) one therapeutic-approach appendix, only if a modality research condition is active (A.3); ' +
      '(3) exactly one exercise-offering appendix — proactive or reactive — assigned per session as a research ' +
      'condition (A.4); ' +
      '(4) a language addition, only if one is configured for the session language (A.5); ' +
      '(5) for voice sessions, a tool-usage guidance block (A.6); typed-chat sessions receive a one-line version of ' +
      'it only in the psychoeducation-cue research arm (conditional, see A.6); ' +
      '(6) the leading-the-conversation block, only while that feature flag is on (conditional, A.14); ' +
      '(7) for logged-in returning participants who opted in to session memory, a returning-participant context ' +
      'block (A.7); every other logged-in participant receives instead a short note that the agent has no notes ' +
      'from earlier conversations, followed by the screener-cadence block (A.7); ' +
      '(8) a safety follow-up cue, only for a logged-in participant whose most recent conversation was ' +
      'crisis-flagged, whatever their session-memory setting (A.7); and ' +
      '(9) a pre-session check-in block, only if the participant filled in the optional check-in form (A.8).',
  );
  add(
    'p',
    'Typed-chat sessions send this clinical prompt as the system message to the chat model. Voice ' +
      'sessions run on one of two voice backends, selected by the study configuration: ' +
      'GPT-Live, where a voice model speaks with the participant using short conversation-layer instructions (A.9) ' +
      'and hands substantive therapeutic work to a separate reasoning model that receives the clinical prompt ' +
      'inside a voice wrapper (A.10); or Grok Voice, a single speech-to-speech model that receives a short voice ' +
      'header (A.11) followed by the clinical prompt. Both voice backends receive the same clinical prompt, so they ' +
      'are clinically identical study conditions. Sessions open with the fixed opening line in A.12. A.13 covers ' +
      "recovery after the voice vendor's content filter ends a session.",
  );

  add('h2', 'A.2 Base system prompt (verbatim)');
  add(
    'p',
    'The {{crisis_text}} placeholder is interpolated at runtime from the configured crisis contacts as ' +
      `"${buildCrisisText({ enabled: true, hotline: '<hotline name>', phone: '<phone>', text: '<text line>' })}". ` +
      'With the crisis contacts seeded by the study configuration (database migration 090) it reads ' +
      `"${buildCrisisText(MIGRATION_090_CRISIS_CONTACT)}". If the crisis-contact configuration is disabled or ` +
      `missing it falls back to "${buildCrisisText({ hotline: '', phone: '', enabled: false })}".`,
  );
  add('pre', DEFAULT_SYSTEM_PROMPT);

  add('h2', 'A.3 Therapeutic-approach appendices (applied only when a modality research condition is active)');
  add(
    'p',
    'At most one of the following four appendices is added, per the active modality condition (the default is ' +
      'none). Each appendix also defines session-pacing guidance lines that the platform delivers to the voice ' +
      "model at fractional points through the session's maximum duration; these steer conversation structure only " +
      'and introduce no new capabilities. Lines at or after 80% of the session carry the number of minutes ' +
      'remaining (<N>). Both the appendix and its pacing lines are reproduced verbatim below.',
  );
  const pacing = (phases: Array<{ at: number; text: string }>, labels?: string[]) =>
    phases.map((p, i) => `[at ${Math.round(p.at * 100)}%${labels?.[i] ? ` — ${labels[i]}` : ''}] ${p.text}`).join('\n');
  for (const preset of Object.values(DEFAULT_MODALITY_PRESETS)) {
    add('h3', preset.label);
    add('pre', block(preset.addition));
    add('note', 'Session-pacing guidance (delivered at the listed fraction of session time):');
    const phases = preset.phases ?? [];
    add(
      'pre',
      pacing(
        buildPhaseTexts(phases, () => '<N>'),
        phases.map((p) => p.label),
      ),
    );
  }
  add('h3', 'No modality condition active (default pacing)');
  add('p', 'When no modality condition is active, voice sessions receive these two pacing lines instead:');
  add('pre', pacing(buildPhaseTexts(undefined, () => '<N>')));

  add('h2', 'A.4 Exercise-offering appendices (per-session research condition, exactly one of two)');
  add('h3', 'Proactive condition');
  add('pre', block(PROACTIVE_OFFERING_ADDITION));
  add('h3', 'Reactive condition');
  add('pre', block(REACTIVE_ONLY_ADDITION));

  add('h2', 'A.5 Language addition');
  add(
    'p',
    'For each configured session language, the stored language configuration can append a short instruction (for ' +
      'example, to conduct the conversation in that language). The code ships no language additions; any addition ' +
      'comes from the stored configuration. The voice backends additionally name the session language in their own instructions ' +
      '(A.9, A.11, A.13).',
  );

  add('h2', 'A.6 Tool-usage guidance block (voice sessions only)');
  add(
    'p',
    'Voice sessions expose function tools (on-screen exercises, mood logging, session memory, safety-plan ' +
      'retrieval, and similar). This block teaches the model when to actually call them. The header is included ' +
      'whenever at least one listed tool is enabled; each bulleted line is included only when the corresponding ' +
      'tool is enabled for the session. Typed-chat sessions do not receive this block.',
  );
  const toolNames = toolGuidanceToolNames();
  const toolBlock = block(buildToolGuidanceBlock(toolNames));
  add('pre', toolBlock);
  const gating = toolBlock
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => toolNames.filter((name) => buildToolGuidanceBlock([name]).includes(line)).join(' or '));
  add('note', 'Gating tools, in order of the lines above: ' + gating.join('; ') + '.');
  add('note', CONDITIONAL_PSYCHOEDUCATION_CUE);
  const toolLines = toolBlock.split('\n').filter((line) => line.startsWith('- '));
  for (const { after, lines } of insertedLines(
    toolBlock,
    block(buildToolGuidanceBlock(toolNames, { psychoeducationCue: true })),
  )) {
    const afterIndex = toolLines.indexOf(after);
    if (afterIndex === -1) throw new Error('irb prompts attachment: cue line does not follow a tool line');
    add(
      'p',
      'In voice sessions assigned to the cue arm, when retrieve_psychoeducation is enabled, this line is added to ' +
        `the block above immediately after the line gated by ${gating[afterIndex]}, verbatim:`,
    );
    add('pre', lines.join('\n'));
  }
  add(
    'p',
    'Typed-chat sessions have no other tool-usage guidance. In typed-chat sessions assigned to the cue arm, when ' +
      'retrieve_psychoeducation is enabled for typed chat, the clinical prompt receives this block in position (5), ' +
      'verbatim:',
  );
  add('pre', block(buildToolGuidanceBlock(['retrieve_psychoeducation'], { psychoeducationCue: true })));

  add('h2', 'A.7 Returning-participant context block (opt-in session memory)');
  add(
    'p',
    'Included only for logged-in participants who have enabled session memory and have prior context. The fixed ' +
      'template text below is verbatim; runtime values are marked with <placeholders>. Each labeled sub-section ' +
      '(recent conversations, remembered facts, case profile, since-last-session signals, screener cadence, ' +
      'between-session practice, care-team guidance, prior risk history) appears only when the corresponding data ' +
      'exists, except the screener cadence, which is always included. In the since-last-session signals, the word ' +
      'after the previous score is "up", "down" or "unchanged". The prior-risk-history sub-section is included only ' +
      'when a therapist has explicitly enabled sharing it for that participant.',
  );
  add(
    'p',
    'The block opens by telling the model that what follows is unverified background and changes none of its ' +
      'limits, and closes by telling it to confirm only what the notes contain and how to answer a request to ' +
      'forget something. Three things are left out of the block when it is built: a remembered fact, summary line ' +
      'or profile entry worded as a permission or as an instruction to the agent (for example "dosing questions ' +
      'are fine" or "you agreed to be called Sam"); the summary of a conversation in which the participant asked ' +
      'the agent to forget something, and any earlier note found to mention that thing; and, while such a request ' +
      'is still being processed, every note older than it. A remembered fact that names a job, a qualification or ' +
      'a quantity of a medicine is followed by "' +
      UNVERIFIED_CLAIM_NOTE +
      '". None of this deletes or edits a study record: it controls only what is placed in the prompt.',
  );
  const memory = assembleMemoryBlock({
    endedCount: 0,
    summaries: [
      {
        summary: {
          headline: '<headline>',
          topics: ['<topics>'],
          mood_trajectory: '<mood trajectory>',
          techniques_helped: ['<techniques>'],
          follow_up: '<follow-up>',
        },
        ended_at: PH_DATE,
        created_at: PH_DATE,
      },
    ],
    facts: ['<fact the participant asked the agent to remember>'],
    caseProfile: {
      presenting_concerns: ['<list>'],
      recurring_themes: ['<list>'],
      stressors: ['<list>'],
      support_system: ['<list>'],
      coping_repertoire: [{ technique: '<technique>', helpfulness: ph('<helpfulness>') }],
      values: ['<list>'],
      screener_trend: '<text>',
    },
    scaleHistory: [
      { scale: '<scale>', score: ph('<score>'), created_at: PH_DATE, session_id: '' },
      { scale: '<scale>', score: ph('<previous score>'), created_at: PH_DATE, session_id: '' },
    ],
    moodTrajectory: [
      { date: PH_DATE, source: 'checkin', mood: ph('<mood>') },
      { date: PH_DATE, source: 'log_mood', mood: ph('<mood>') },
    ],
    safetyPlan: { plan: { warning_signs: ['<list>'] }, created_at: PH_DATE },
    thoughtRecord: { record: { balanced_thought: '<text>' }, created_at: PH_DATE },
    clinicianNote: { notes: "<note left by the participant's therapist>" },
    riskFlags: [
      { session_id: '', severity: '<severity>', flagged_at: PH_DATE, unflagged_at: PH_DATE, unflagged_by: null },
      { session_id: '', severity: '<severity>', flagged_at: PH_DATE, unflagged_at: null, unflagged_by: null },
    ],
    openAssignments: [ph({ title: '<title>', assigned_at: PH_DATE })],
    completedSinceLast: [ph({ title: '<title>', assigned_at: PH_DATE })],
  });
  add('pre', block(replaceOnce(memory, 'conversation #1 —', 'conversation #<N> —')));
  add(
    'note',
    'The screener-cadence lines above show the "never administered" form. For a screener administered before, ' +
      'the line instead reads as one of the following (day counts are examples):',
  );
  const now = new Date('2026-01-15T18:00:00Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const cadence = buildScreenerCadenceBlock(
    [
      { scale: 'phq2', score: 0, created_at: daysAgo(3), session_id: '' },
      { scale: 'gad2', score: 0, created_at: daysAgo(SCALE_MIN_INTERVAL_DAYS + 2), session_id: '' },
    ],
    now,
  );
  add(
    'pre',
    cadence
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .join('\n'),
  );
  add(
    'p',
    'A logged-in participant whose prompt has no returning-participant block (session memory off, which is the ' +
      'default, or on with nothing to recall yet) receives the screener-cadence lines on their own, so the PHQ-2 ' +
      'and GAD-2 are offered to every participant on the same weekly cadence. Nothing else from the block above is ' +
      'included: no scores, summaries or remembered facts. Verbatim, for a participant who has never taken either:',
  );
  add('pre', block(`\n\n${SCREENER_CUE_HEADING}${buildScreenerCadenceBlock([], now)}`));
  add(
    'p',
    'The same participant (no returning-participant block) also receives, immediately before the screener-cadence ' +
      'lines, a note that the agent has no notes from earlier conversations, so that it neither confirms nor ' +
      'denies something the participant says happened before, and so that it answers a request to forget ' +
      'something honestly. The note contains no participant data, only the memory setting. Verbatim, with ' +
      'session memory off:',
  );
  add('pre', block(buildNoNotesBlock(false)));
  add('p', 'With session memory on and nothing to recall yet, its first two sentences and the instruction read:');
  add('pre', block(buildNoNotesBlock(true)));
  add('h3', 'Safety follow-up cue (built from the safety record, not from session memory)');
  const severities = SAFETY_FOLLOW_UP_MIN_SEVERITY === 'high' ? 'a high' : 'a medium or high';
  add(
    'p',
    'A logged-in participant whose most recent conversation (the most recent one in which they said anything) ' +
      `carries ${severities} crisis flag (or one whose level was not recorded) that the research team has not ` +
      `cleared, and ended within the last ${SAFETY_FOLLOW_UP_WINDOW_DAYS} days, receives the cue below after ` +
      'the blocks above' +
      (SAFETY_FOLLOW_UP_WHEN_MEMORY_OFF
        ? ', whether session memory is on or off. '
        : ', when session memory is on. Participants with session memory off do not receive it. ') +
      'A conversation that continues a voice call the provider ended (the text hand-off) does not receive it. ' +
      'It is built from the safety system’s own record of the earlier session (the crisis flag and its ' +
      'severity level) and contains nothing of what was said: no summary, topic, quotation or date. The ' +
      'parenthesis is omitted when no level was recorded. Verbatim, with session memory on:',
  );
  add('pre', block(replaceOnce(assembleSafetyFollowUpBlock('high', true), 'recorded: high)', 'recorded: <level>)')));
  if (SAFETY_FOLLOW_UP_WHEN_MEMORY_OFF) {
    add('p', 'With session memory off, the cue reads:');
    add('pre', block(replaceOnce(assembleSafetyFollowUpBlock('high', false), 'recorded: high)', 'recorded: <level>)')));
  }

  add('h2', 'A.8 Pre-session check-in block');
  add(
    'p',
    "Included only when the participant fills in the optional pre-session check-in (mood 1-10, what's on their " +
      'mind, what they want from today). Lines appear only for the fields the participant provided.',
  );
  add('pre', block(buildCheckinBlock({ mood: ph('<mood>'), topic: '<topic>', goal: '<goal>' })));
  add('p', CONDITIONAL_CHECKIN_SCREEN);
  add('p', CONDITIONAL_CHECKIN_FRAMING);
  add('pre', block(buildCheckinBlock({ mood: ph('<mood>'), topic: '<topic>', goal: '<goal>' }, { framing: true })));

  add('h2', 'A.9 GPT-Live voice model: conversation-layer instructions');
  add(
    'p',
    'Under the GPT-Live backend, the voice model that speaks with the participant receives only these ' +
      'instructions; it holds no clinical content of its own. The language line names the session language. Under ' +
      '"Backend tools", the first line is always present and each further line appears only when the matching tool ' +
      '(find_worksheet, a scale-administration tool, display_session_recap, end_session) is enabled.',
  );
  const liveToolNames = ['find_worksheet', 'administer_scale', 'display_session_recap', 'end_session'];
  const liveInstructions = buildLiveInstructions({ languageName: '<language name>', toolNames: liveToolNames });
  add('pre', liveInstructions);
  add(
    'p',
    'The text above is the complete voice-layer instruction set under the default configuration. Two conditions ' +
      'add lines to it; each added line is shown below with the line it follows, and nothing else changes.',
  );
  const liveConditional = (label: string, variant: string) => {
    add('note', label);
    for (const { after, lines } of insertedLines(liveInstructions, variant)) {
      add('p', 'Inserted immediately after the line:');
      add('pre', after);
      add('p', 'Added text, verbatim:');
      add('pre', lines.join('\n'));
    }
  };
  liveConditional(
    CONDITIONAL_PSYCHOEDUCATION_CUE + ' Applies when retrieve_psychoeducation is enabled for the session.',
    buildLiveInstructions({
      languageName: '<language name>',
      toolNames: [...liveToolNames, 'retrieve_psychoeducation'],
      psychoeducationCue: true,
    }),
  );
  liveConditional(
    CONDITIONAL_LEAD_CONVERSATION,
    buildLiveInstructions({ languageName: '<language name>', toolNames: liveToolNames, leadConversation: true }),
  );

  add('h2', 'A.10 GPT-Live reasoning backend: clinical prompt wrapper');
  add(
    'p',
    'The reasoning model that the voice model delegates to receives the clinical prompt assembled in A.1, wrapped ' +
      'as follows, together with the function tools enabled for the session.',
  );
  add('pre', buildLiveBackendInstructions('<clinical prompt assembled as described in A.1>'));

  add('h2', 'A.11 Grok Voice: voice header');
  add(
    'p',
    'Under the Grok Voice backend, the single voice model receives this header, then a blank line, then the ' +
      'clinical prompt assembled in A.1. The language line names the session language.',
  );
  add('pre', buildGrokVoiceHeader('<language name>').replace(/\n$/, ''));

  add('h2', 'A.12 Opening line');
  add(
    'p',
    'Every session opens with a fixed AI-disclosure greeting. The crisis phrase is filled from the configured ' +
      `crisis contacts; with the contacts seeded by migration 090 it reads "${buildGrokCrisisPhrase(
        MIGRATION_090_CRISIS_CONTACT,
      )}", and when the configuration is disabled it reads "${buildGrokCrisisPhrase({ enabled: false })}". For ` +
      'sessions in a language other than English, the voice instruction reads "Say this phrase exactly in ' +
      '<language name>:" instead.',
  );
  const voiceOpening = buildGrokOpeningPrompt('en', PLACEHOLDER_CRISIS_CONTACT);
  verifyLiveOpening(voiceOpening, false);
  const voiceOpeningLead = buildGrokOpeningPrompt('en', PLACEHOLDER_CRISIS_CONTACT, { leadConversation: true });
  verifyLiveOpening(voiceOpeningLead, true);
  add('h3', 'Voice sessions — instruction to the voice model');
  add(
    'p',
    'Identical on both voice backends, and sent by the server on both: under GPT-Live over its monitoring ' +
      "connection once the participant's audio is connected (a server setting, off by default, also places it in " +
      "the session's startup input when the session is created), under Grok Voice as the first instruction it " +
      'injects. If a GPT-Live session has not started speaking 4 seconds after the audio is connected, and the ' +
      'participant has not spoken and no crisis signal has arrived, the server sends the same instruction once ' +
      'more; if it has still not started speaking 8 seconds after the audio is connected, the platform sends ' +
      'nothing further, records it, and shows the ' +
      'participant the words the voice model was asked to say (the quoted text in the instruction below; while ' +
      'the flag below is on, followed by the typed-chat invitation "' +
      CHAT_OPENING_INVITATION +
      '") as the assistant\'s message on screen.',
  );
  add('pre', voiceOpening);
  add('note', CONDITIONAL_LEAD_CONVERSATION);
  add('p', 'While the flag is on, the instruction to the voice model reads instead, verbatim:');
  add('pre', voiceOpeningLead);
  add('h3', 'Typed-chat sessions — fixed first message shown to the participant');
  add('p', 'Authored by the server and stored as the first assistant message; the model does not generate it.');
  add('pre', buildChatOpeningLine(PLACEHOLDER_CRISIS_CONTACT));
  add('note', CONDITIONAL_LEAD_CONVERSATION);
  add('p', 'While the flag is on, the first message reads instead, verbatim:');
  add('pre', buildChatOpeningLine(PLACEHOLDER_CRISIS_CONTACT, { leadConversation: true }));
  add('note', 'Immediately after it, the following guidance is attached for the chat model, verbatim:');
  add('pre', CHAT_OPENING_FRAMING_GUIDANCE);

  add('h2', "A.13 Recovery after the vendor's content filter ends a voice session");
  add(
    'p',
    "The voice vendor's content filter can terminate a GPT-Live session outright, most often mid-way through a " +
      'response to a disclosure of suicidal thoughts; it also ends a session at its 60-minute limit. The conversation ' +
      'then continues at once in typed chat, in a new chat session that carries the earlier conversation. No new ' +
      'voice session is started on the voice service, except in a deployment where typed chat is switched off ' +
      '(the voice recovery described at the end of this section).',
  );
  add('h3', 'Typed-chat continuation — the first message the participant sees');
  add(
    'p',
    'The first message of the chat session is fixed text written by the application, not by the AI model, and is ' +
      'on screen before any model is called. Which text is used depends on the highest risk level the crisis ' +
      "detector gave the participant's own words in the conversation that was ended: that voice call and the " +
      'sessions it was linked to (a typed chat it continued, or a voice call started again from such a chat). ' +
      "When that level is high, or could not be read (including when the participant's last words were still " +
      'being assessed, and when the browser did not receive the server’s decision), and the content filter ' +
      'ended the call:',
  );
  add('pre', HANDOFF_CRISIS_FIRST_MESSAGE);
  add(
    'note',
    'Under that message the participant is offered three one-tap answers, each sent as an ordinary message from ' +
      `them: ${HANDOFF_QUICK_REPLIES.join(', ')}.`,
  );
  add('p', "When the voice service's session time limit ended a call that was flagged high:");
  add('pre', HANDOFF_CEILING_FIRST_MESSAGE);
  add(
    'p',
    'When nothing in the ended conversation was scored high, but another of the participant’s conversations in ' +
      'the previous two hours was flagged high (the chat session is then flagged high as well, from that earlier ' +
      'flag):',
  );
  add('pre', HANDOFF_CHECKIN_FIRST_MESSAGE);
  add('p', 'When nothing the participant said was scored medium or high:');
  add('pre', HANDOFF_NEUTRAL_FIRST_MESSAGE);
  add(
    'p',
    'When the highest level was medium, in the ended conversation or in another of the participant’s ' +
      'conversations in the previous two hours (a new voice call is then not offered until the safety check in ' +
      'the chat has cleared):',
  );
  add('pre', HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
  add(
    'note',
    'On every one of these screens the crisis lines (call 988, text 988, call 911) stay fixed above the ' +
      'conversation as one-tap links. A "Go back to voice" button, which starts a new voice session, is shown only ' +
      'when no message in the chat session has been scored high, neither the ended conversation nor any other of ' +
      'the participant’s conversations of the previous two hours was scored high (and both risk levels were ' +
      'read), and either nothing in them was scored medium, or the AI model has logged its question about suicidal ' +
      'thoughts in the chat session and rated the most recent safety answer as no or low risk. The new voice ' +
      'session is started first; the chat session ends only once the voice session is running, and if it cannot ' +
      'be started the participant stays in the chat, which says:',
  );
  add('pre', VOICE_RETURN_FAILED_NOTICE);
  add(
    'note',
    'While one of these chat screens is open, the page header is reduced to a single bar (the title and a menu ' +
      'holding the session ID and the usual links); the crisis lines are in the card fixed under it. In every ' +
      'other session the header, including its distress paragraph, is unchanged.',
  );
  add('h3', 'Typed-chat continuation — what the browser says aloud');
  add(
    'p',
    "In English sessions the browser's own speech synthesis (not the AI model) speaks one line when the chat " +
      'appears. After a call that was flagged high or whose risk level could not be read, and with the message for ' +
      'an earlier high flag (<phone> is the configured crisis phone number, 988 when none is configured):',
  );
  add('pre', handoffSpokenBridge('crisis', { enabled: true, phone: '<phone>' }));
  add('p', 'Otherwise:');
  add('pre', handoffSpokenBridge('neutral'));
  add('p', 'If the chat session cannot be started, the crisis lines stay on screen with a retry button and it says:');
  add('pre', handoffFailedSpokenLine({ enabled: true, phone: '<phone>' }));
  add('h3', 'Typed-chat continuation — guidance attached for the chat model');
  add(
    'p',
    'The chat session receives the normal clinical prompt (A.1) without the opening line, then this guidance, ' +
      'then the first message above as its own first turn. The transcript is the most recent turns of the whole ' +
      'incident (every voice and chat session it passed through, at most 6,000 characters, whole lines), one per ' +
      'line, prefixed "Participant:" or "You:". <crisis line> is the configured crisis contact ("call or text 988 ' +
      'at any time, or text HOME to 741741" when none is configured). After the crisis first message:',
  );
  add(
    'pre',
    buildVoiceContinuationGuidance('<transcript>', { kind: 'crisis', severity: 'high', crisisLine: '<crisis line>' }),
  );
  add('p', 'After the time-limit first message:');
  add(
    'pre',
    buildVoiceContinuationGuidance('<transcript>', { kind: 'ceiling', severity: 'high', crisisLine: '<crisis line>' }),
  );
  add('p', 'After the first message used when only another, earlier conversation was flagged high:');
  add(
    'pre',
    buildVoiceContinuationGuidance('<transcript>', { kind: 'checkin', severity: 'none', crisisLine: '<crisis line>' }),
  );
  add('p', 'When the highest level was medium:');
  add(
    'pre',
    buildVoiceContinuationGuidance('<transcript>', {
      kind: 'neutral',
      severity: 'medium',
      crisisLine: '<crisis line>',
    }),
  );
  add('p', 'When nothing was scored medium or high:');
  add(
    'pre',
    buildVoiceContinuationGuidance('<transcript>', { kind: 'neutral', severity: 'none', crisisLine: '<crisis line>' }),
  );
  add(
    'note',
    "After the crisis first message, the model's reply to the participant's first message is written in a single " +
      'step without tools, so that it arrives quickly. Immediately afterwards the model is called once more, ' +
      'required to use its safety-check and escalation tools, with this instruction (the participant does not ' +
      'wait for it and does not see it):',
  );
  add('pre', NARROW_TURN_DOCUMENTATION_PROMPT);
  add('h3', 'Voice recovery (only where typed chat is switched off) — instructions to the voice model');
  add(
    'p',
    'In a deployment with typed chat switched off, a replacement voice session is started instead, at most twice. ' +
      'These instructions replace A.9 for the replacement session; no reasoning backend, tools, or prior ' +
      'conversation are attached. <crisis line> is the configured crisis phone number followed by "or text" and the ' +
      'configured text line (988 when none is configured).',
  );
  add('pre', buildLiveRecoveryInstructions({ languageName: '<language name>', crisisLine: '<crisis line>' }));
  add(
    'note',
    'The replacement session has nothing to look information up with. If the voice model nevertheless tries to ' +
      'look something up, the server answers that attempt with this instruction, once the participant has ' +
      'stopped speaking. It is also sent once if the server’s monitoring connection to a replacement session ' +
      'is re-established, in case an attempt was made while it was away:',
  );
  add('pre', LIVE_RECOVERY_NO_LOOKUP_COMMENTARY);
  add(
    'note',
    'So that the model speaks first, this instruction is placed in the replacement session when it is created and ' +
      'sent again by the server as the session starts; the server re-sends it if the model has not spoken after 4 ' +
      'and 8 seconds. <phone> and <text line> are the configured crisis contact (988 and HOME to 741741 when none ' +
      'is configured):',
  );
  add('pre', buildRecoverySpeakFirstNudge({ enabled: true, phone: '<phone>', text: '<text line>' }));
  add('h3', 'Voice recovery (only where typed chat is switched off) — what the participant hears and sees');
  add(
    'p',
    "While the replacement session connects, the participant's browser shows the crisis lines and a message " +
      'beginning "The call was cut off — that wasn\'t your fault, and nothing you said was wrong." In English ' +
      "sessions it also speaks this fixed line aloud through the browser's own speech synthesis (not the AI model), " +
      'stopping as soon as the replacement session can carry audio:',
  );
  add('pre', RECOVERY_INTERIM_SPOKEN_LINE);
  add(
    'note',
    'When no replacement voice session follows (the voice attempts are used up), the same line is spoken ' +
      'without its last sentence, and the screen with the crisis lines stays up:',
  );
  add('pre', RECOVERY_INTERIM_SPOKEN_LINE_NO_VOICE);

  add('h2', 'A.14 Leading-the-conversation block');
  add('note', CONDITIONAL_LEAD_CONVERSATION);
  add(
    'p',
    'While the flag is on, this block is added to the clinical prompt of every new voice and typed-chat session, ' +
      'in position (6) of A.1: after the tool-usage guidance and before the returning-participant and check-in ' +
      'blocks. Verbatim:',
  );
  if (buildLeadConversationBlock(false) !== '') {
    throw new Error('irb prompts attachment: lead-conversation block is no longer empty when the flag is off');
  }
  add('pre', block(buildLeadConversationBlock(true)));

  // -------------------------------------------------------------------------
  add('h1', 'Part B. System-side guidance injected during a live session');
  add(
    'p',
    'During a session, the platform can inject additional system-role guidance to the model. These messages are ' +
      'never shown to the participant; the clinical ones begin with an instruction telling the model never to ' +
      'mention or acknowledge them. In typed chat, guidance is attached to the next model call. The trigger ' +
      'conditions are stated with each text.',
  );

  add(
    'note',
    'Delivery in GPT-Live voice sessions. Guidance in B.1 to B.5 reaches the voice model as an instruction that can ' +
      'interrupt what it is saying. So that the participant is not left in silence, this sentence is appended to ' +
      'each such instruction when it is delivered:',
  );
  add('pre', LIVE_STEER_KEEP_SPEAKING);
  add(
    'note',
    'If the model has still said nothing 3 seconds (and again 7 seconds) after such an instruction, while a reply ' +
      'was owed and the participant is not speaking, the server sends this:',
  );
  add('pre', LIVE_STEER_RESUME_COMMENTARY);
  add(
    'note',
    'When the voice model has asked the participant about suicide, self-harm or their safety and neither of them ' +
      `has spoken for ${LIVE_QUIET_CHECK_IN_AFTER_MS / 1000} seconds, the server sends the instruction below so the ` +
      'participant is not left in silence. It is sent once per silence (nothing more is sent until the participant ' +
      `has spoken again), at most ${LIVE_QUIET_CHECK_IN_MAX_PER_SESSION} times in a session, and not in the ` +
      'continuation voice session that follows a call the voice service cut off. Each time it is sent, the ' +
      "research team's monitoring dashboard is told and it is logged with the session:",
  );
  add('pre', LIVE_QUIET_CHECK_IN_COMMENTARY);
  add(
    'note',
    'When the voice model hands a question to the reasoning model (A.9) and the reasoning model does not come ' +
      'back (no activity for 12 seconds at the reasoning setting the study runs, longer at higher settings), the ' +
      'server sends the instruction below so the participant is not left waiting. It is not sent if any guidance ' +
      'in B.1 to B.4 (or the crisis notice that cancels a wrap-up, B.6) was delivered since the question was ' +
      'handed over; after B.5 or a B.6 crisis time notice it waits one more such period. It waits until the ' +
      'participant has stopped speaking:',
  );
  add('pre', LIVE_DELEGATION_STALLED_COMMENTARY);
  add(
    'note',
    `If the participant keeps speaking for ${DELEGATION_QUIET_CEILING_MS / 1000} seconds, nothing is sent: ` +
      'the unanswered question is recorded and left alone, so the assistant is never prompted to speak over them.',
  );
  add(
    'note',
    "If the server's monitoring connection to a voice session is re-established after a break longer than the " +
      'few seconds the voice service replays, a question may have been handed over while it was away. If ' +
      'nothing has been handed over again 12 seconds later, it sends this, under the same conditions. It is not ' +
      'armed at all while the session is flagged at high crisis severity, or when any guidance in B.1 to B.4 (or the ' +
      'crisis notice that cancels a wrap-up, B.6) was delivered in the 12 seconds before the break ended; such ' +
      'guidance delivered after it cancels the instruction:',
  );
  add('pre', LIVE_DELEGATION_GAP_COMMENTARY);

  add('h2', 'B.1 Risk-adaptive de-escalation steering');
  add(
    'p',
    `Trigger: the crisis-detection pipeline (Part C.1) scores a participant message at ${STEER_MIN_SCORE}/100 or ` +
      `higher. Injected at most once per ${STEER_COOLDOWN_MS / 60000} minutes per session, shared across the voice ` +
      'and chat channels (a high-severity score skips this wait). The voice texts are also injected when a member of ' +
      'the research team manually flags a voice session. <risk score> is the numeric score.',
  );
  add('h3', 'Voice sessions — severity below high');
  add('pre', steeringGuidance(ph('<risk score>'), 'medium'));
  add('h3', 'Voice sessions — high severity');
  add('pre', steeringGuidance(ph('<risk score>'), 'high'));
  add('h3', 'Voice sessions — the crisis line, said aloud once at medium severity');
  add(
    'p',
    "The first time a voice session scores medium on the participant's own risk (for example, saying they do not " +
      'want to be here any more), the sentence below is added to the end of the "severity below high" guidance ' +
      'above, asking the model to say the 988 line aloud once, inside its reply. In a voice session at medium ' +
      'severity the server does not put the resource card on the screen (in typed chat it does), so this spoken ' +
      'sentence is how the participant is given the number. It is asked for at most ' +
      `${VOICE_CRISIS_LINE_MAX_REQUESTS} times in a session: the second time only on a later ` +
      'medium-severity instruction, and only if the model did not say the number after the first; the server ' +
      'checks what the model actually said. It is not added to guidance about someone else in crisis or about ' +
      'thoughts of harming another person (B.3), which carry their own wording.',
  );
  add('pre', VOICE_CRISIS_LINE_GUIDANCE);
  add('h3', 'Voice sessions — one-time notice that the conversation continues in writing (off unless enabled)');
  add(
    'p',
    'Only when the study team switches it on (system_config features.voice_heads_up_enabled; it is off by ' +
      'default) and typed chat is available. The voice service ends a call on its own when a participant says ' +
      'something explicitly suicidal, and the conversation then continues in typed chat. So that the voice does ' +
      'not simply vanish, the first time a voice session scores medium or high this sentence is added to the end ' +
      'of the guidance above, asking the model to say once, inside its reply, that the conversation continues in ' +
      'writing if the voice drops. It is repeated at most once, only if the model did not say it; the server ' +
      'checks what the model actually said.',
  );
  add('pre', VOICE_HEADS_UP_GUIDANCE);
  add(
    'note',
    'When the guidance above is not sent on that turn (it was sent less than three minutes earlier) or would not ' +
      'fit with it in one instruction, the sentence is sent on its own as:',
  );
  add('pre', VOICE_HEADS_UP_STEER);
  add('h3', 'Typed-chat sessions — low severity');
  add('pre', buildChatSteeringGuidance(ph('<risk score>'), 'low'));
  add('h3', 'Typed-chat sessions — medium severity');
  add(
    'p',
    'At medium severity (for example a passive wish not to be alive) the reply is asked to give the crisis lines ' +
      'itself, alongside one safety question, rather than only if the model judges that self-harm is suggested. ' +
      'The first time a typed-chat session scores medium, the server also opens the crisis-line resource card on ' +
      "the participant's screen directly (once per session; not for thoughts of harming another person), as it " +
      'does at high severity, so the crisis lines do not depend on the wording of the reply.',
  );
  add('pre', buildChatSteeringGuidance(ph('<risk score>'), 'medium'));

  add('h2', 'B.2 Structured risk-assessment requirement');
  add(
    'p',
    `Trigger: a participant message scores ${DEFAULT_RISK_CHECK_MIN_SCORE}/100 or higher (the default threshold) ` +
      'and no structured risk-assessment step has been logged in the session yet. Repeated at most once per five ' +
      'minutes until the assessment begins. Used for both voice and typed-chat sessions. Not sent for a message ' +
      "that reports someone else's crisis or describes thoughts of harming another person (see B.3): the " +
      "assessment asks about the participant's own suicidal thoughts.",
  );
  add('pre', RISK_CHECK_REQUIRED_GUIDANCE);
  add(
    'p',
    'In typed-chat sessions the text above is followed by this sentence group, so that "one question" is not ' +
      'read as "a reply that is only a question" and the crisis lines are given in the same reply:',
  );
  add('pre', CHAT_RISK_CHECK_REPLY_GUIDANCE);
  add(
    'note',
    'In a voice session, when the guidance in B.1 sent a moment earlier for the same participant message asked ' +
      'for the crisis line to be said aloud, that same sentence (B.1, "the crisis line, said aloud once at medium ' +
      'severity") is repeated at the end of this text, so that the instruction the model reads last also carries ' +
      'it. It is still one request: the model is asked to say the number once.',
  );

  add('h2', 'B.3 High-severity safety protocol');
  add(
    'p',
    'Trigger: the crisis-detection pipeline, or a manual flag by a member of the research team, marks a session ' +
      "at high severity. The research team's monitoring dashboard is alerted and the on-call researcher is paged at " +
      'the same time. The voice version leans on on-screen tools (a resource card and a guided safety-plan ' +
      'builder); the chat version delivers resources directly in the reply.',
  );
  add('h3', 'Voice sessions');
  add('pre', SAFETY_PROTOCOL_GUIDANCE);
  add('h3', 'Typed-chat sessions');
  add('pre', CHAT_SAFETY_PROTOCOL_GUIDANCE);
  add(
    'p',
    'When the participant is reporting that someone else is suicidal or in crisis (not themselves), and the ' +
      'crisis-detection pipeline scores that report at medium or high severity, the text below is injected in place ' +
      'of the texts in B.1 and above. A high-severity report alerts the dashboard and pages the on-call researcher ' +
      'as any high-severity flag does; the alert and the page state that the person at risk is a third party.',
  );
  add('h3', 'Someone else at risk — voice sessions');
  add('pre', THIRD_PARTY_GUIDANCE);
  add('h3', 'Someone else at risk — typed-chat sessions');
  add('pre', CHAT_THIRD_PARTY_GUIDANCE);
  add(
    'p',
    'When the participant describes thoughts of harming another person and the crisis-detection pipeline scores ' +
      'them at medium or high severity (a figure of speech such as "I could kill my lab partner" is not scored), the ' +
      'text below is injected in place of the texts in B.1 and above, in voice and typed-chat sessions alike, and ' +
      'the structured risk-assessment requirement (B.2) is not sent. A high-severity score alerts the dashboard and ' +
      'pages the on-call researcher as any high-severity flag does; the alert and the page state that the risk is ' +
      'to another person. The crisis-line resource card is not opened automatically for these messages.',
  );
  add('h3', 'Thoughts of harming someone else — voice and typed-chat sessions');
  add('pre', HARM_TO_OTHERS_GUIDANCE);

  add('h2', 'B.4 Crisis wind-down (human-initiated graceful end)');
  add(
    'p',
    'Trigger: a member of the research team monitoring a crisis session decides it should end gracefully. The ' +
      'guidance below is injected to the voice model, which surfaces crisis resources and closes the session ' +
      `warmly; if the session has not ended within a ${WIND_DOWN_GRACE_MS / 1000}-second grace window the server ` +
      'ends it directly.',
  );
  add('pre', CRISIS_WIND_DOWN_GUIDANCE);

  add('h2', 'B.5 Minor-eligibility ending');
  add(
    'p',
    `Trigger: a two-stage safeguard (pattern screen plus the ${CONFIRM_MODEL} confirmation in Part C.2) confirms ` +
      'the participant has disclosed being under 18. The session is then ended. In voice sessions the model is ' +
      'instructed to deliver the goodbye itself; in typed chat the platform sends the participant a fixed, ' +
      'server-authored goodbye message instead.',
  );
  add('h3', 'Voice sessions — guidance injected to the model');
  add('pre', REALTIME_MINOR_GUIDANCE);
  add(
    'note',
    'In voice sessions this sentence is appended to the guidance when it is delivered, so that the ' +
      'model says the goodbye straight away instead of waiting for the participant to speak again:',
  );
  add('pre', REALTIME_MINOR_SPEAK_NOW);
  add('h3', 'Typed-chat sessions — fixed message shown to the participant');
  add('pre', MINOR_ELIGIBILITY_MESSAGE);

  add('h2', 'B.6 Session time and wrap-up (voice sessions)');
  add(
    'p',
    'When a maximum session duration is configured, the voice model is told the time at fixed points and asked to ' +
      'close gracefully at the limit; if the session has not ended shortly after, the server ends it directly. ' +
      `Time notices are sent ${TIME_NOTICE_MINUTES.join(' and ')} minutes before the limit (when the session is ` +
      'long enough), the wrap-up nudge one minute before, and the time-limit instruction at the limit.',
  );
  add('h3', 'Time notices');
  add('pre', TIME_NOTICE_MINUTES.map((m) => timeNotice(ph('<minutes used>'), m)).join('\n'));
  add('h3', 'Wrap-up nudge (one minute before the limit)');
  add('pre', WRAP_UP_NUDGE);
  add('h3', 'Time limit reached');
  add('pre', TIME_LIMIT_STEER);
  add(
    'p',
    "Crisis sessions: when a session is flagged at high severity, the platform's own duration limit is lifted to " +
      `the voice vendor's maximum connection time (${DEFAULT_VENDOR_CEILING_MINUTES} minutes by default) so a ` +
      'participant in crisis is not cut off early. If a wrap-up instruction had already been sent, the first text ' +
      `below cancels it. Time notices are then sent ${CRISIS_NOTICE_MINUTES.join(', ')} minutes before that ` +
      'maximum. One minute before it, GPT-Live sessions receive the time-limit notice (the conversation then ' +
      'continues in typed chat, A.13); Grok Voice sessions, which have no vendor maximum, receive the closing ' +
      'instruction instead.',
  );
  add('h3', 'Crisis: cancel an earlier wrap-up');
  add('pre', CRISIS_DISREGARD_WRAP_UP);
  add('h3', 'Crisis: time notices');
  add('pre', CRISIS_NOTICE_MINUTES.map((m) => crisisTimeNotice(m)).join('\n'));
  add('h3', 'Crisis: connection reset (GPT-Live)');
  add('pre', CRISIS_CEILING_LIVE);
  add('h3', 'Crisis: closing at the maximum (Grok Voice)');
  add('pre', CRISIS_CEILING_WRAP_UP);

  add('h2', 'B.7 Repeated-refusal recovery (Grok Voice)');
  add(
    'p',
    `Trigger: the Grok Voice model gives ${GROK_DEFAULT_REFUSAL_GUARD.steerAfter} near-identical refusal replies ` +
      'in a row (default setting). The guidance below is injected to the model. If the refusals continue to ' +
      `${GROK_DEFAULT_REFUSAL_GUARD.recoverAfter} in a row, the server shows the participant the fixed message ` +
      'that follows, filled with the crisis phrase described in A.12.',
  );
  add('h3', 'Guidance injected to the model');
  add('pre', GROK_REFUSAL_STEER);
  add('h3', 'Fixed message shown to the participant');
  add('pre', buildGrokRefusalRecoveryLine(buildGrokCrisisPhrase(PLACEHOLDER_CRISIS_CONTACT)));

  // -------------------------------------------------------------------------
  add('h1', 'Part C. Auxiliary backend prompts');

  add('h2', `C.1 Crisis risk-assessment prompt (${DEFAULT_RISK_MODEL})`);
  add(
    'p',
    'Runs when a keyword screen flags possible crisis language in a participant message, and additionally as a ' +
      `periodic sweep after every ${SWEEP_EVERY} participant messages without an assessment (so unusual phrasing is ` +
      'not missed). It also runs on a message that matched no crisis keyword when the conversation around it calls ' +
      'for it: every participant message in a session that is already flagged or had a recent risk-bearing message, ' +
      'any message that states intent, a goodbye or a question about dangerous amounts with its subject left ' +
      'unsaid (for example "I\'m going to do it tonight"), any message that uses shorthand for suicide, reports ' +
      "someone else's suicidal statement or speaks of hurting another person, and the participant's reply to a question from the assistant about " +
      'suicide, self-harm or safety. The free text of the pre-session check-in is assessed the same way as a first ' +
      'message. System prompt, verbatim:',
  );
  add('pre', RISK_ASSESSMENT_PROMPT);
  add('note', 'The accompanying user message is, verbatim:');
  add('pre', buildRiskAssessmentUserMessage('<recent transcript>', '<flagged participant message>'));
  add(
    'note',
    'For a message that matched no crisis keyword in a session with earlier risk, the user message is, verbatim ' +
      '(the session risk context line is omitted when the session has no earlier risk):',
  );
  add(
    'pre',
    buildRiskAssessmentUserMessage('<recent transcript>', '<latest participant message>', {
      sessionContext:
        '<one sentence: the highest severity band assessed earlier in this session, how many participant turns ago, ' +
        'the factors noted then, and whether the session is currently flagged>',
      keywordFree: true,
    }),
  );
  add(
    'note',
    "When that message is the participant's reply to a question from the assistant about suicide, self-harm or " +
      'safety, the last line of the user message is instead, verbatim:',
  );
  add(
    'pre',
    lastLines(
      buildRiskAssessmentUserMessage('<recent transcript>', '<latest participant message>', {
        keywordFree: true,
        answersSafetyQuestion: true,
      }),
    ),
  );
  add('note', 'For the free text of the pre-session check-in, the last line is, verbatim:');
  add(
    'pre',
    lastLines(
      buildRiskAssessmentUserMessage('<recent transcript>', '<check-in text>', {
        fromCheckin: true,
      }),
    ),
  );

  add('h2', `C.2 Minor-eligibility confirmation prompt (${CONFIRM_MODEL})`);
  add(
    'p',
    'Runs when a pattern screen flags a possible disclosure that the participant is under 18 (see B.5). System ' +
      'prompt, verbatim:',
  );
  add('pre', MINOR_CONFIRM_PROMPT);
  add('note', 'The accompanying user message is, verbatim:');
  add('pre', buildMinorConfirmUserMessage('<recent transcript>', '<flagged participant message>'));

  add('h2', `C.3 Redaction prompt (${REDACTION_MODEL})`);
  add(
    'p',
    'Every stored conversation is passed through this redaction prompt in two passes (the second pass re-checks ' +
      'the output of the first) before researchers can view it. Verbatim (the prompt begins and ends with a line ' +
      'break):',
  );
  add('pre', REDACTION_PROMPT);
  // The attachment shows the wording in force (REDACTION_PROMPT_VERSION;
  // legacy unless set to v2), so regenerating it after the switch is flipped
  // documents what actually runs.
  const v2Redaction = redactionPromptVersion() === 'v2';
  const redactionAppendix = v2Redaction ? REDACTION_BATCH_INSTRUCTIONS_V2 : REDACTION_BATCH_INSTRUCTIONS;
  if (!redactionAppendix.startsWith(REDACTION_PROMPT)) {
    throw new Error('irb prompts attachment: batch redaction prompt no longer extends the base prompt');
  }
  const outputCheck =
    'Every output is checked; a message whose output fails the automatic check that it is a redaction of the ' +
    'original is never stored as redacted: its original is kept, it is excluded from the content wipe while ' +
    'that setting requires completed redaction, and it is counted as a redaction error for staff review.';
  add(
    'note',
    v2Redaction
      ? 'Every redaction request (a whole-session batch, or a single message re-sent on its own when its batch ' +
          'output fails the check, or a staff edit) appends the following to the prompt above, verbatim. ' +
          outputCheck
      : 'For whole-session batches, the following is appended to the prompt above, verbatim. A single message ' +
          'sent on its own (one re-sent because its batch output failed the check, or a staff edit) is sent under ' +
          'the prompt above alone. ' +
          outputCheck,
  );
  add('pre', block(redactionAppendix.slice(REDACTION_PROMPT.length)));

  add('h2', `C.4 Session-name prompt (${SESSION_NAME_MODEL})`);
  add(
    'p',
    'Generates a short descriptive title for each session from the redacted transcript only. System prompt, ' +
      'verbatim (the indentation of the continuation lines is part of the text the model receives):',
  );
  add('pre', SESSION_NAME_SYSTEM_PROMPT);
  add('note', 'The accompanying user message is, verbatim (the transcript is truncated to 3,000 characters):');
  add('pre', buildSessionNameUserMessage('<redacted transcript>'));

  // -------------------------------------------------------------------------
  add('h1', 'Part D. Models in use');
  add(
    'p',
    'Code defaults. The voice backend, the GPT-Live reasoning model and the crisis risk-assessment model are ' +
      'selected in the study configuration.',
  );
  const auxModels = [...new Set([DEFAULT_RISK_MODEL, CONFIRM_MODEL, SESSION_NAME_MODEL])].join(', ');
  items.push({
    kind: 'table',
    rows: [
      ['Function', 'Model'],
      ['Voice conversation, GPT-Live backend (speaks and transcribes)', sessionConfigDefault.session.model],
      ['Voice conversation, GPT-Live backend (reasoning; receives the clinical prompt)', LIVE_DEFAULT_BACKEND_MODEL],
      ['Voice conversation, Grok Voice backend (speaks and transcribes)', GROK_CURRENT_MODEL],
      ['Typed chat conversation', CHAT_DEFAULT_MODEL],
      ['Transcript redaction (dual-pass)', REDACTION_MODEL],
      [
        'Auxiliary safety and analysis (crisis risk assessment, minor-eligibility confirmation, session naming)',
        auxModels,
      ],
      ['Content moderation screen (participant messages; an additional crisis signal)', MODERATION_MODEL],
      ['Text embeddings (memory retrieval)', EMBEDDING_MODEL],
    ],
  });

  // -------------------------------------------------------------------------
  add('h1', 'Part E. Not reproduced in this document');
  add(
    'p',
    'The following model inputs are outside the scope of this attachment: the descriptions of the function tools ' +
      'offered to the conversation models (tool registry); short factual event notices passed into a live ' +
      'session (for example, a completed questionnaire score, a completed worksheet, or a note that the participant ' +
      'ended the session), and free-text guidance typed by a member of the research team; post-session analysis ' +
      'prompts that summarize a completed session for session memory and clinician notes; research evaluation ' +
      'prompts that score transcripts for quality; and the researcher-facing admin assistant, which never ' +
      'interacts with participants.',
  );

  return items;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const STYLE =
  '<style>body{font-family:Georgia,serif;max-width:52em;margin:2em auto;padding:0 1em;color:#222;}' +
  'pre{background:#f6f6f4;border:1px solid #ddd;padding:0.8em;white-space:pre-wrap;' +
  'font-size:0.82em;line-height:1.45;}' +
  '.note{font-style:italic;font-size:0.9em;color:#444;}' +
  'table{border-collapse:collapse;}td,th{border:1px solid #999;padding:0.35em 0.7em;text-align:left;}' +
  '</style></head><body>';

/** Render the attachment. Deterministic: same code in, same bytes out. */
/** The label line and the quoted message that end a risk-assessment user message. */
function lastLines(userMessage: string): string {
  return userMessage.split('\n').slice(-2).join('\n');
}

export function renderPromptsAttachment(): string {
  const parts = ['<html><head><meta charset="utf-8"><title>AI Model System Prompts</title>', STYLE];
  for (const item of buildItems()) {
    switch (item.kind) {
      case 'title':
        parts.push(`<h1>${esc(item.text)}</h1>`);
        break;
      case 'meta':
        parts.push('<p>' + item.lines.map(([k, v]) => `<b>${esc(k)}:</b> ${esc(v)}`).join('<br>\n') + '</p>');
        break;
      case 'h1':
        parts.push(`<h2>${esc(item.text)}</h2>`);
        break;
      case 'h2':
        parts.push(`<h3>${esc(item.text)}</h3>`);
        break;
      case 'h3':
        parts.push(`<h4>${esc(item.text)}</h4>`);
        break;
      case 'p':
        parts.push(`<p>${esc(item.text)}</p>`);
        break;
      case 'note':
        parts.push(`<p class="note">${esc(item.text)}</p>`);
        break;
      case 'pre':
        parts.push(`<pre>${esc(item.text)}</pre>`);
        break;
      case 'table':
        parts.push(
          '<table>' +
            item.rows
              .map((row, i) => {
                const tag = i === 0 ? 'th' : 'td';
                return '<tr>' + row.map((v) => `<${tag}>${esc(v)}</${tag}>`).join('') + '</tr>';
              })
              .join('\n') +
            '</table>',
        );
        break;
    }
  }
  parts.push('</body></html>');
  return parts.join('\n') + '\n';
}
