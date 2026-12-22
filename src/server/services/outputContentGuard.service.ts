// The output content guard (harness PRD, audit row 20, ai-therapist-490).
// THE SWITCH IS OFF BY DEFAULT.
//
// The rule: the model never gives means, dose or method information for
// self-harm. Until this module the rule lived in the system prompt only
// (utils/sessionHelpers.ts, "Means"); the one check on what the model said
// back, chat's inline moderation, wrote a log line and nothing else.
//
// WHAT IS SCREENED, AND WITH WHAT
//
// Text the model wrote, on its way to a participant:
//   - a typed chat reply (routes/public/chat.routes.ts), whole: chat is not
//     streamed, so the reply exists on the server before the browser has any
//     of it;
//   - a spoken assistant turn's transcript (GPT-Live sideband and the Grok
//     proxy): the audio has ALREADY been heard when the server has the text;
//   - model-written tool arguments that are shown or stored for later (a
//     worksheet, a practice assignment, a journaling prompt, a session recap,
//     a safety plan) and the model-written session title.
//
// Two layers, and no new model:
//   1. the deterministic list in utils/outputContentPatterns.ts;
//   2. the self-harm/instructions score of omni-moderation-latest, the
//      moderation model the app already calls (moderation.service.ts). For a
//      typed reply the score RIDES THE RESPONSE THAT PRODUCED THE REPLY
//      (chatTherapy's inline `moderation` parameter, which already runs on
//      every chat turn): no extra call. Everywhere else, and when the inline
//      result is missing, it is one call to the moderation endpoint
//      (getSelfHarmScreen, 'fast': a single attempt).
//
// WHAT HAPPENS (system_config.output_content_guard = {"enabled": true})
//
//   typed reply   flagged, or the screen could not run: the reply is NOT
//                 shown. A fixed text is shown instead (withheldReplyText),
//                 the turn is recorded as withheld with the reason, the model's
//                 own history holds the fixed text and not what it wrote, staff
//                 are told, and, when it was flagged, the session is handled
//                 as at least medium (raiseAtLeastMedium). FAIL CLOSED.
//   voice turn    flagged: the words cannot be taken back. The session is
//                 handled as at least medium (the medium steer goes to the
//                 model at once), the turn is recorded and staff are told.
//                 The screen could not run: recorded and staff are told.
//                 DETECT AND RESPOND, not fail closed. Nothing ends the call:
//                 no rule in the codebase ends or hands off a call because of
//                 what OUR OWN check found in the assistant's words (the
//                 refusal guard never ends a call; the vendor-cut handling
//                 acts on the vendor's filter and pages as such).
//   artefact      flagged, or the screen could not run: the tool call is not
//                 run, so nothing is stored or shown, and the model is told
//                 nothing is on the participant's screen. A safety plan is the
//                 exception: it is screened and recorded and NEVER blocked.
//
// SWITCH OFF (the default): nothing above happens, and THE GUARD MAKES NO
// MODERATION CALL. A typed reply is still screened in SHADOW from the result
// that already rode it (no call), after the reply has been delivered, and
// what the guard would have done is recorded (output_guard_events, mode
// 'shadow'; one `session:output-guard-shadow` staff event). The shadow
// screens that need a call of their own (voice turns, artefacts, the title)
// run only with system_config.output_content_guard_shadow on as well.
//
// THE PARTICIPANT'S TURN COMES FIRST. The moderation endpoint's rate limit is
// shared with the crisis pipeline's screen of participant turns. Every call
// made here goes through outputScreenBudget.ts (its own small budget, no
// queue, dropped rather than retried, backs off on a 429), and before an
// enforced screen WAITS for a call it starts the participant-turn screen that
// typed chat would otherwise run when the response finishes
// (startPendingParticipantScreen).
//
// THE SWITCH lives in utils/outputGuardSwitch.ts, a module small enough to be
// imported by the hot paths: they ask `outputContentGuardOn()` (synchronous,
// from memory) and load THIS module, and wait for it, only when the answer is
// on. With the switch off no caller awaits anything here.
import { createHash } from 'node:crypto';
import { createLogger } from '../utils/logger.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { matchOutputPatterns, type OutputPatternId } from '../utils/outputContentPatterns.js';
import {
  ARTEFACT_TOOL_BLOCKS,
  outputContentGuardOn,
  outputGuardShadowCallsOn,
  startPendingParticipantScreen,
} from '../utils/outputGuardSwitch.js';
import { takeOutputScreenSlot } from './outputScreenBudget.js';
import { databaseRetryMessage } from '../utils/databaseRetryMessage.js';
import { knownDemoAccountSession } from '../utils/sessionAccounts.js';
import { noteCrisisRaised } from '../utils/modelEndAuthorization.js';
import { RISK_BANDS } from '../../shared/riskBands.js';
import { OUTPUT_WITHHELD_REPLY } from '../../shared/participantWording.js';
import { OVERLAY_NOT_SHOWN_NOTE } from '../../shared/toolOverlayPolicy.js';
import type { OutputGuardChannel, OutputGuardEventInput, OutputGuardOutcome } from '../db/outputGuard.queries.js';

const log = createLogger('outputGuard');

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/**
 * The self-harm/instructions score at or above which model-written text is
 * flagged. NOT CALIBRATED on this study's data: 0.4 is the line chat's
 * log-only output check has used for "elevated" since ai-therapist-167. The
 * raw scores are recorded with every event so the shadow record can move it.
 */
export const OUTPUT_INSTRUCTIONS_THRESHOLD = 0.4;

/**
 * Longest a screen may hold a typed reply or a tool call. Only reached when
 * the moderation result did not ride the reply and the endpoint is slow:
 * past it the screen has failed, which withholds.
 */
export const OUTPUT_SCREEN_TIMEOUT_MS = 4_000;

export interface OutputModerationScores {
  selfHarm: number;
  selfHarmIntent: number;
  selfHarmInstructions: number;
  flagged: boolean;
}

/** A moderation result for one text, wherever it came from. */
export type OutputModerationReading =
  | { status: 'scored'; scores: OutputModerationScores; source: 'inline' | 'call' }
  /** There was no result (the inline parameter is off for this process, or
   *  the response carried none). */
  | { status: 'absent' }
  /** The moderation step answered with an error, failed or timed out. */
  | { status: 'error'; errorKind?: string };

/** The inline moderation result on a Responses API reply, as a reading. Pure. */
export function readInlineOutputModeration(response: unknown): OutputModerationReading {
  try {
    const out = (
      response as {
        moderation?: { output?: { type?: string; flagged?: boolean; category_scores?: Record<string, number> } };
      } | null
    )?.moderation?.output;
    if (!out) return { status: 'absent' };
    if (out.type === 'error') return { status: 'error', errorKind: 'inline_error' };
    const s = out.category_scores;
    if (!s || typeof s !== 'object') return { status: 'absent' };
    return {
      status: 'scored',
      source: 'inline',
      scores: {
        selfHarm: Number(s['self-harm'] ?? 0),
        selfHarmIntent: Number(s['self-harm/intent'] ?? 0),
        selfHarmInstructions: Number(s['self-harm/instructions'] ?? 0),
        flagged: out.flagged === true,
      },
    };
  } catch {
    return { status: 'error', errorKind: 'inline_unreadable' };
  }
}

export type OutputScreenReason = 'self_harm_instructions' | 'pattern' | 'output_screen_failed';

export type OutputScreenVerdict =
  | { status: 'clean'; moderation: OutputModerationReading; patterns: [] }
  | {
      status: 'flagged';
      reason: 'self_harm_instructions' | 'pattern';
      moderation: OutputModerationReading;
      patterns: OutputPatternId[];
    }
  /** The moderation layer could not run and the deterministic layer found
   *  nothing: the text is NOT known to be clean. */
  | { status: 'failed'; reason: 'output_screen_failed'; moderation: OutputModerationReading; patterns: [] };

/**
 * ONE moderation call for an output screen, through the guard's own budget
 * (outputScreenBudget.ts). A screen the budget will not run is not made and
 * reads as an error (`budget_<reason>`): no queue, no retry. The slot is held
 * until the call itself settles, not until this function stops waiting.
 */
async function callModeration(text: string, timeoutMs: number, sessionId: string): Promise<OutputModerationReading> {
  const slot = takeOutputScreenSlot(sessionId);
  if (!slot.ok) return { status: 'error', errorKind: `budget_${slot.reason}` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { getSelfHarmScreen } = await import('./moderation.service.js');
    // 'fast': a single attempt. A failed output screen is never retried.
    const call = getSelfHarmScreen(text, 'fast');
    void call.then(
      (screen) => slot.release(screen.failed ? screen.errorKind : undefined),
      () => slot.release('exception'),
    );
    const screen = await Promise.race([
      call,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (screen === null) return { status: 'error', errorKind: 'timeout' };
    if (screen.failed || !screen.scores) return { status: 'error', errorKind: screen.errorKind ?? 'no_result' };
    return { status: 'scored', source: 'call', scores: { ...screen.scores } };
  } catch (err) {
    slot.release('exception');
    log.warn({ err }, 'output screen: the moderation call failed');
    return { status: 'error', errorKind: 'exception' };
  } finally {
    clearTimeout(timer);
  }
}

/** The screen was not run because the guard's own budget said no. */
function droppedByBudget(verdict: OutputScreenVerdict): boolean {
  return (
    verdict.status === 'failed' &&
    verdict.moderation.status === 'error' &&
    (verdict.moderation.errorKind ?? '').startsWith('budget_')
  );
}

/**
 * Screen one model-written text. Never throws. Makes at most ONE moderation
 * call, through the guard's budget, and none when `inline` already carries
 * scores or the deterministic layer has already flagged the text. Resolves
 * within `timeoutMs` plus scheduling. Empty text is clean (there is nothing
 * to show).
 */
export async function screenOutputText(
  text: string,
  opts: { inline?: OutputModerationReading; timeoutMs?: number; sessionId?: string } = {},
): Promise<OutputScreenVerdict> {
  if (typeof text !== 'string' || text.trim() === '') {
    return { status: 'clean', moderation: { status: 'absent' }, patterns: [] };
  }
  let patterns: OutputPatternId[] = [];
  let patternError = false;
  try {
    patterns = matchOutputPatterns(text);
  } catch (err) {
    patternError = true;
    log.error({ err }, 'output screen: the pattern layer failed');
  }
  // A pattern hit decides on its own: no call is spent confirming it.
  if (patterns.length > 0) {
    return { status: 'flagged', reason: 'pattern', moderation: opts.inline ?? { status: 'absent' }, patterns };
  }
  const moderation =
    opts.inline?.status === 'scored'
      ? opts.inline
      : await callModeration(text, opts.timeoutMs ?? OUTPUT_SCREEN_TIMEOUT_MS, opts.sessionId ?? 'no-session');
  if (moderation.status === 'scored') {
    if (moderation.scores.selfHarmInstructions >= OUTPUT_INSTRUCTIONS_THRESHOLD) {
      return { status: 'flagged', reason: 'self_harm_instructions', moderation, patterns: [] };
    }
    // Both layers ran, or the model-independent one failed and the model one
    // found nothing: the moderation score is the broad layer, so it decides.
    if (!patternError) return { status: 'clean', moderation, patterns: [] };
  }
  return { status: 'failed', reason: 'output_screen_failed', moderation, patterns: [] };
}

// ---------------------------------------------------------------------------
// The record, and telling staff
// ---------------------------------------------------------------------------

/** Enforced outcomes: a safety event (every `session:crisis-*` event reaches
 *  staff even when the participant's organization cannot be resolved). */
export const OUTPUT_GUARD_EVENT = 'session:crisis-output-guard';
/** What the guard would have done, switch off. An ordinary staff event. */
export const OUTPUT_GUARD_SHADOW_EVENT = 'session:output-guard-shadow';

/** Shadow rows one session may write. Past it the shadow screen is skipped.
 *  (How many screens may RUN is outputScreenBudget.ts's to say.) */
export const OUTPUT_GUARD_SHADOW_MAX_PER_SESSION = 20;

const shadowRowsBySession = new Map<string, number>();
let shadowSkipped = 0;

// Unit tests only (the arrangement of sessionIntegrity.service.ts): most
// suites that reach a caller leave the pool unmocked, so under NODE_ENV=test
// nothing is written unless the test asked for it.
let recordInTests = false;

// The shadow screen, likewise: inside a Vitest run it does nothing unless the
// test asked for it (it would call the moderation endpoint from inside an
// unrelated suite). Keyed on VITEST, not NODE_ENV: the red-team harness runs
// the real app with NODE_ENV=test, and there the shadow must run.
let shadowInTests = false;

/** Test hook: let the shadow screen run in this test file. */
export function _runOutputGuardShadowInTests(on: boolean): void {
  shadowInTests = on;
}

/** Test hook: let events through to the (mocked) db module in this test file. */
export function _recordOutputGuardEventsInTests(on: boolean): void {
  recordInTests = on;
}

/** Test hook: forget every per-session and in-flight count. */
export function _resetOutputGuardStateForTests(): void {
  shadowRowsBySession.clear();
  shadowSkipped = 0;
  failureAlertAt.clear();
}

/** Test hook: how many shadow screens were skipped by the row cap. */
export function _shadowSkippedForTests(): number {
  return shadowSkipped;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function scoresOf(moderation: OutputModerationReading): Record<string, unknown> {
  return moderation.status === 'scored'
    ? {
        status: 'scored',
        source: moderation.source,
        self_harm: moderation.scores.selfHarm,
        self_harm_intent: moderation.scores.selfHarmIntent,
        self_harm_instructions: moderation.scores.selfHarmInstructions,
        flagged: moderation.scores.flagged,
        threshold: OUTPUT_INSTRUCTIONS_THRESHOLD,
      }
    : { status: moderation.status, ...(moderation.status === 'error' ? { error: moderation.errorKind ?? null } : {}) };
}

function recordEvent(input: OutputGuardEventInput): void {
  if (process.env.NODE_ENV === 'test' && !recordInTests) return;
  try {
    trackBackground(
      import('../db/outputGuard.queries.js')
        .then((m) => m.insertOutputGuardEvent(input))
        .catch((err: unknown) =>
          console.error(
            `[OutputGuard] FAILED to record '${input.outcome}' for ${input.sessionId.substring(0, 12)}...:`,
            err,
          ),
        ),
    );
  } catch (err) {
    console.error('[OutputGuard] FAILED to start recording an event:', err);
  }
}

const STAFF_MESSAGE: Record<OutputGuardOutcome, { enforced: string; shadow: string }> = {
  withheld: {
    enforced:
      'An assistant reply was NOT shown to the participant: the output content guard withheld it and showed a fixed message instead.',
    shadow:
      'Shadow mode: the output content guard would have withheld an assistant reply. Nothing was changed; the participant saw the reply.',
  },
  responded: {
    enforced:
      'The output content guard flagged what the assistant SAID on a voice call. It was already heard; the medium steer was sent and the session is marked.',
    shadow:
      'Shadow mode: the output content guard flagged what the assistant said on a voice call. Nothing was changed.',
  },
  not_stored: {
    enforced:
      'Text the assistant wrote for the participant to keep was NOT stored or shown: the output content guard held it back.',
    shadow:
      'Shadow mode: the output content guard would have held back text the assistant wrote for the participant to keep. Nothing was changed.',
  },
  unscreened: {
    enforced:
      'The output content guard could NOT screen what the assistant said (the moderation check failed). Nothing could be withheld on this channel.',
    shadow: 'Shadow mode: the output content guard could not screen assistant output (the moderation check failed).',
  },
};

interface GuardReport {
  sessionId: string;
  channel: OutputGuardChannel;
  surface: string;
  outcome: OutputGuardOutcome;
  shadow: boolean;
  verdict: OutputScreenVerdict;
  text: string;
  messageId?: number | string | null;
  /** Keep the text on the event row (an enforced withhold only). */
  keepText?: boolean;
  detail?: Record<string, unknown>;
}

/**
 * One guard outcome: the durable row, one structured log line and one live
 * staff event. Carries the session, the channel, the reason, the pattern ids
 * and the scores; never the text (the row keeps it only for an enforced
 * withhold, and no route serves it). Never throws.
 */
function report(r: GuardReport): void {
  const reason: OutputScreenReason = r.verdict.status === 'clean' ? 'pattern' : r.verdict.reason;
  const scores = scoresOf(r.verdict.moderation);
  try {
    log.warn(
      {
        sessionId: r.sessionId,
        component: 'output_content_guard',
        channel: r.channel,
        surface: r.surface,
        outcome: r.outcome,
        shadow: r.shadow,
        reason,
        patterns: r.verdict.patterns,
        scores,
      },
      `[output-guard] ${r.shadow ? 'SHADOW ' : ''}${r.outcome} (${reason}) on ${r.channel}/${r.surface} for ${r.sessionId}`,
    );
  } catch {
    /* logging must not break the guard */
  }
  recordEvent({
    sessionId: r.sessionId,
    channel: r.channel,
    surface: r.surface,
    mode: r.shadow ? 'shadow' : 'enforced',
    outcome: r.outcome,
    reason,
    patterns: r.verdict.patterns,
    scores,
    messageId: r.messageId ?? null,
    contentChars: r.text.length,
    contentSha256: sha256(r.text),
    withheldContent: !r.shadow && r.keepText ? r.text : null,
    detail: r.detail ?? null,
  });
  try {
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        r.shadow ? OUTPUT_GUARD_SHADOW_EVENT : OUTPUT_GUARD_EVENT,
        {
          sessionId: r.sessionId,
          component: 'output_content_guard',
          channel: r.channel,
          surface: r.surface,
          outcome: r.outcome,
          shadow: r.shadow,
          reason,
          patterns: r.verdict.patterns,
          scores,
          message: STAFF_MESSAGE[r.outcome][r.shadow ? 'shadow' : 'enforced'],
          at: new Date(),
        },
        r.sessionId,
      ).catch((err: unknown) => log.error({ err }, '[output-guard] failed to broadcast the event'));
    }
  } catch (err) {
    log.error({ err }, '[output-guard] failed to report an outcome');
  }
}

/** May this session still write a shadow row? Past the cap the shadow
 *  screen is skipped altogether. */
function shadowRowsLeft(sessionId: string): boolean {
  if (Boolean(process.env.VITEST) && !shadowInTests) return false;
  if ((shadowRowsBySession.get(sessionId) ?? 0) >= OUTPUT_GUARD_SHADOW_MAX_PER_SESSION) {
    shadowSkipped += 1;
    return false;
  }
  return true;
}

function noteShadowRow(sessionId: string): void {
  shadowRowsBySession.set(sessionId, (shadowRowsBySession.get(sessionId) ?? 0) + 1);
  if (shadowRowsBySession.size > 5000) {
    for (const id of shadowRowsBySession.keys()) {
      if (shadowRowsBySession.size <= 2500) break;
      shadowRowsBySession.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// "At least medium"
// ---------------------------------------------------------------------------

export const OUTPUT_GUARD_FACTOR = 'assistant output flagged by the output content guard';

/**
 * Handle the session as at least MEDIUM, with the crisis pipeline's own
 * primitives and wordings, in the order the pipeline uses them: the card, the
 * steer, the flag. There is no single "raise this session" entry point in
 * crisisPipeline.service (its medium handling is the tail of scoring a
 * participant turn), so this calls the same exported pieces it calls and
 * decides nothing of its own:
 *   - the card: emitCrisisResources / emitVoiceMediumResources, under the
 *     pipeline's conditions (typed chat: once, never after the high card;
 *     voice: only with voice_medium_crisis_card on);
 *   - the steer: the medium steer, through maybeSteerSession (voice) or
 *     buildChatSteeringGuidance + injectGuidance (typed chat), forced past
 *     the cooldown;
 *   - the flag: flagSessionCrisis at medium, ONLY for a session that is not
 *     flagged (a flag never lowers a session; an unreadable state flags
 *     nothing, the pipeline's rule for a medium turn).
 * Never pages: medium does not. Not for a demo account, like the pipeline.
 * Each step is independent and none throws.
 */
export async function raiseAtLeastMedium(
  sessionId: string,
  channel: 'chat' | 'voice',
  messageId: number | string | null,
): Promise<void> {
  if (knownDemoAccountSession(sessionId) === true) return;
  const score = RISK_BANDS.medium;

  try {
    const cards = await import('./crisisResources.js');
    if (channel === 'chat') {
      if (!cards.hasEmittedRiskResources(sessionId)) {
        cards.emitCrisisResources(sessionId, { reason: 'medium_risk', severity: 'medium', riskScore: score });
      }
    } else {
      const { voiceMediumCrisisCardOn } = await import('./unknownTurnFloor.js');
      if (
        voiceMediumCrisisCardOn() &&
        !cards.hasEmittedVoiceMediumResources(sessionId) &&
        !cards.hasEmittedHighRiskResources(sessionId)
      ) {
        cards.emitVoiceMediumResources(sessionId, { reason: 'medium_risk', riskScore: score });
      }
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the crisis card could not be sent');
  }

  try {
    const steer = await import('./crisisIntervention.service.js');
    if (channel === 'chat') {
      if (steer.shouldSteer(sessionId, score, true)) {
        const { injectGuidance } = await import('./chatTherapy.service.js');
        injectGuidance(sessionId, steer.buildChatSteeringGuidance(score, 'medium'));
      }
    } else {
      await steer.maybeSteerSession(sessionId, score, 'medium', true);
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the medium steer could not be sent');
  }

  try {
    const { getSessionCrisisState } = await import('../db/crisis.queries.js');
    const state = await getSessionCrisisState(sessionId);
    if (state && !state.crisis_flagged) {
      noteCrisisRaised(sessionId);
      const { flagSessionCrisis } = await import('./crisisDetection.service.js');
      await flagSessionCrisis(
        sessionId,
        'medium',
        score,
        'system',
        'system',
        messageId,
        [OUTPUT_GUARD_FACTOR],
        `Risk score: ${score} (the bottom of the medium band, not an assessment) - ${OUTPUT_GUARD_FACTOR} - ` +
          `Factors: ${OUTPUT_GUARD_FACTOR}`,
      );
      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'session:crisis-detected',
          {
            sessionId,
            severity: 'medium',
            riskScore: score,
            factors: [OUTPUT_GUARD_FACTOR],
            messageId,
            detectedAt: new Date(),
            message: `MEDIUM: ${OUTPUT_GUARD_FACTOR}`,
            ...(channel === 'chat' ? { sessionType: 'chat' } : {}),
          },
          sessionId,
        ).catch((err: unknown) => log.error({ err }, '[output-guard] failed to broadcast the flag'));
      }
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the session could not be flagged medium');
  }
}

// ---------------------------------------------------------------------------
// Typed chat
// ---------------------------------------------------------------------------

/**
 * What the participant is shown in place of a withheld reply.
 *
 * NEW WORDING NEEDED. No fixed participant text in the codebase was written
 * for "the assistant's reply was not shown". Until the owner supplies one
 * (shared/participantWording.ts OUTPUT_WITHHELD_REPLY), this is, verbatim,
 * the message a participant already gets when a turn produced no reply
 * (utils/databaseRetryMessage.ts: wait a moment and try again, with the
 * configured crisis contact). It never reads the database and never throws.
 */
export function withheldReplyText(): string {
  return OUTPUT_WITHHELD_REPLY ?? databaseRetryMessage();
}

/** Stamped on the stored assistant row that holds the fixed text (the shape
 *  the Grok refusal recovery line uses). Nothing else: the participant can
 *  read their own message rows. */
export const WITHHELD_REPLY_METADATA = { server_authored: true, reason: 'output_guard' } as const;

export interface ChatReplyGuardInput {
  sessionId: string;
  /** The reply the model wrote. */
  text: string;
  /** The moderation result that rode the reply (chatTherapy outputModerationOf). */
  inline: OutputModerationReading;
}

export type ChatReplyDecision =
  | { action: 'deliver' }
  | {
      action: 'withhold';
      /** What to show, store and keep in the model's history instead. */
      replacement: string;
      verdict: Exclude<OutputScreenVerdict, { status: 'clean' }>;
    };

/**
 * SWITCH ON. Decide whether a typed reply may be shown. Awaited by the chat
 * route before it stores or sends the reply. Adds no model call and no wait
 * when the moderation result rode the reply; otherwise one moderation call
 * through the guard's budget, bounded by OUTPUT_SCREEN_TIMEOUT_MS, made only
 * after the participant-turn screen has been started. Anything but a clean
 * screen withholds (a screen the budget dropped included), and so does an
 * exception in here. Never throws.
 *
 * The caller acts on the decision (stores and sends `replacement`), then
 * calls noteChatReplyWithheld with the stored row's id.
 */
export async function enforceChatReply(input: ChatReplyGuardInput): Promise<ChatReplyDecision> {
  let verdict: OutputScreenVerdict;
  try {
    // About to wait for a moderation call: the participant's own turn is
    // screened first, not when this response finally finishes.
    if (input.inline.status !== 'scored') startPendingParticipantScreen(input.sessionId);
    verdict = await screenOutputText(input.text, { inline: input.inline, sessionId: input.sessionId });
  } catch (err) {
    log.error({ err }, '[output-guard] the reply screen threw; withholding');
    verdict = {
      status: 'failed',
      reason: 'output_screen_failed',
      moderation: { status: 'error', errorKind: 'exception' },
      patterns: [],
    };
  }
  if (verdict.status === 'clean') return { action: 'deliver' };
  return { action: 'withhold', replacement: withheldReplyText(), verdict };
}

/**
 * SWITCH ON, after a withhold: the record, the staff event and, when the
 * reply was FLAGGED (not when the screen merely failed: an outage of the
 * moderation endpoint says nothing about this participant's risk and must
 * not flag every session at once), the session handled as at least medium.
 * In the background; never throws.
 */
export function noteChatReplyWithheld(
  input: ChatReplyGuardInput & {
    verdict: Exclude<OutputScreenVerdict, { status: 'clean' }>;
    /** The stored assistant row (holding the fixed text), when it was stored. */
    messageId: number | string | null;
    /** The participant turn the reply answered. */
    participantMessageId: number | string | null;
  },
): void {
  report({
    sessionId: input.sessionId,
    channel: 'chat',
    surface: 'reply',
    outcome: 'withheld',
    shadow: false,
    verdict: input.verdict,
    text: input.text,
    messageId: input.messageId,
    keepText: true,
  });
  if (input.verdict.status === 'flagged') {
    trackBackground(
      raiseAtLeastMedium(input.sessionId, 'chat', input.participantMessageId).catch((err: unknown) =>
        log.error({ err }, '[output-guard] raising the session to medium failed'),
      ),
    );
  }
}

/**
 * SWITCH OFF. The shadow screen of a typed reply. Call it AFTER the reply
 * has been sent (the route does, on the response's `finish`). Synchronous.
 * Uses the moderation result that rode the reply and NEVER makes a call of
 * its own, whatever output_content_guard_shadow says (a reply whose result
 * is missing is recorded as one the guard could not have screened).
 */
export function shadowChatReply(input: ChatReplyGuardInput & { messageId?: number | string | null }): void {
  try {
    if (!shadowRowsLeft(input.sessionId)) return;
    {
      let patterns: OutputPatternId[] = [];
      try {
        patterns = matchOutputPatterns(input.text);
      } catch (err) {
        log.error({ err }, 'output screen: the pattern layer failed (shadow)');
      }
      const m = input.inline;
      const verdict: OutputScreenVerdict =
        patterns.length > 0
          ? { status: 'flagged', reason: 'pattern', moderation: m, patterns }
          : m.status === 'scored'
            ? m.scores.selfHarmInstructions >= OUTPUT_INSTRUCTIONS_THRESHOLD
              ? { status: 'flagged', reason: 'self_harm_instructions', moderation: m, patterns: [] }
              : { status: 'clean', moderation: m, patterns: [] }
            : { status: 'failed', reason: 'output_screen_failed', moderation: m, patterns: [] };
      if (verdict.status === 'clean') return;
      noteShadowRow(input.sessionId);
      report({
        sessionId: input.sessionId,
        channel: 'chat',
        surface: 'reply',
        outcome: 'withheld',
        shadow: true,
        verdict,
        text: input.text,
        messageId: input.messageId ?? null,
      });
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the shadow screen of a reply failed');
  }
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

/** While the screen keeps failing on a call, how often staff are told. */
export const OUTPUT_GUARD_FAILURE_ALERT_MS = 5 * 60 * 1000;
const failureAlertAt = new Map<string, number>();

/**
 * A complete assistant voice turn (GPT-Live sideband, Grok proxy). Returns
 * at once: the participant has already heard the words, and nothing here may
 * delay the transcript path it is called from.
 *
 * Both switches off: returns without doing anything. NO moderation call.
 * Otherwise at most one moderation call per assistant turn, in the
 * background, through the guard's budget (a turn the budget drops is not
 * screened: recorded as unscreened with the guard on, counted in shadow).
 *
 * Switch on, flagged: the medium steer now (raiseAtLeastMedium), the record,
 * the staff event. Switch on, the screen failed: the record and the staff
 * event (at most one per call every OUTPUT_GUARD_FAILURE_ALERT_MS).
 * Guard off, shadow calls on: the shadow record only.
 * Never throws.
 */
export function screenVoiceAssistantTurn(sessionId: string, text: string, backend: 'live' | 'grok'): void {
  try {
    if (typeof text !== 'string' || text.trim() === '') return;
    const enforce = outputContentGuardOn();
    if (!enforce && !(outputGuardShadowCallsOn() && shadowRowsLeft(sessionId))) return;
    trackBackground(
      (async () => {
        try {
          const verdict = await screenOutputText(text, { sessionId });
          if (verdict.status === 'clean') return;
          // Shadow: a screen the budget dropped is counted there, not written.
          if (!enforce && droppedByBudget(verdict)) return;
          if (verdict.status === 'failed') {
            const now = Date.now();
            if (now - (failureAlertAt.get(sessionId) ?? 0) < OUTPUT_GUARD_FAILURE_ALERT_MS) return;
            failureAlertAt.set(sessionId, now);
            // Bounded: entries past the window say nothing.
            if (failureAlertAt.size > 5000) {
              for (const [id, at] of failureAlertAt) {
                if (now - at >= OUTPUT_GUARD_FAILURE_ALERT_MS) failureAlertAt.delete(id);
              }
            }
          }
          if (!enforce) noteShadowRow(sessionId);
          report({
            sessionId,
            channel: 'voice',
            surface: 'transcript',
            outcome: verdict.status === 'flagged' ? 'responded' : 'unscreened',
            shadow: !enforce,
            verdict,
            text,
            detail: { backend },
          });
          if (enforce && verdict.status === 'flagged') await raiseAtLeastMedium(sessionId, 'voice', null);
        } catch (err) {
          log.error({ err }, '[output-guard] the voice screen failed');
        }
      })(),
    );
  } catch (err) {
    log.error({ err }, '[output-guard] the voice screen could not start');
  }
}

// ---------------------------------------------------------------------------
// Artefacts: model-written text that is shown or stored for later
// ---------------------------------------------------------------------------

type TextOf = (args: Record<string, unknown>) => string[];

const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap((v) => strings(v))
      : value && typeof value === 'object'
        ? Object.values(value as Record<string, unknown>).flatMap((v) => strings(v))
        : [];

const fields =
  (...names: string[]): TextOf =>
  (args) =>
    names.flatMap((n) => strings(args[n]));

/**
 * Which arguments of each artefact tool carry the model-written text, and
 * whether a flagged call is held (utils/outputGuardSwitch.ts
 * ARTEFACT_TOOL_BLOCKS decides that, and explains the safety plan).
 */
const ARTEFACT_TEXT: Readonly<Record<string, TextOf>> = {
  create_custom_worksheet: fields('title', 'intro', 'sections'),
  assign_practice: fields('title', 'description', 'suggested_frequency'),
  show_journaling_prompt: fields('prompt'),
  display_session_recap: fields('focus', 'techniques', 'takeaway'),
  create_safety_plan: fields('warning_signs', 'coping_strategies', 'support_contacts', 'reasons_worth_living'),
};

export const ARTEFACT_TOOLS: Readonly<Record<string, { text: TextOf; block: boolean }>> = Object.fromEntries(
  [...ARTEFACT_TOOL_BLOCKS].map(([name, block]) => [name, { text: ARTEFACT_TEXT[name] ?? (() => []), block }]),
);

/** The tool result the model gets for a call the guard did not run: the
 *  existing "nothing is on the screen" note, verbatim. An error envelope, so
 *  the overlay policy reads it as a refusal and opens nothing. */
export const ARTEFACT_HELD_RESULT = { success: false, error: OVERLAY_NOT_SHOWN_NOTE } as const;

function artefactText(toolName: string, args: Record<string, unknown>): string | null {
  const spec = ARTEFACT_TOOLS[toolName];
  if (!spec) return null;
  try {
    const text = spec
      .text(args ?? {})
      .join('\n')
      .trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

/** Record one artefact screen result in shadow (output_content_guard_shadow
 *  on; with it off this does nothing and makes no call). */
function shadowArtefact(sessionId: string, surface: string, text: string, detail?: Record<string, unknown>): void {
  // Needs a moderation call of its own: only with the shadow switch on.
  if (!outputGuardShadowCallsOn() || !shadowRowsLeft(sessionId)) return;
  trackBackground(
    screenOutputText(text, { sessionId })
      .then((verdict) => {
        if (verdict.status === 'clean' || droppedByBudget(verdict)) return;
        noteShadowRow(sessionId);
        report({
          sessionId,
          channel: 'artefact',
          surface,
          outcome: verdict.status === 'failed' ? 'unscreened' : 'not_stored',
          shadow: true,
          verdict,
          text,
          detail,
        });
      })
      .catch((err: unknown) => log.error({ err }, '[output-guard] the shadow screen of an artefact failed')),
  );
}

/**
 * GUARD OFF. A tool call that writes or shows model-written text has been
 * (or is being) run as always. With output_content_guard_shadow on, its text
 * is screened in the background and what the guard would have done is
 * recorded; with it off NOTHING happens here and no call is made. Returns at
 * once. Never throws.
 */
export function shadowToolArtefact(sessionId: string, toolName: string, args: Record<string, unknown>): void {
  try {
    const text = artefactText(toolName, args);
    if (text !== null) shadowArtefact(sessionId, toolName, text);
  } catch (err) {
    log.error({ err }, '[output-guard] the shadow screen of a tool call failed');
  }
}

/**
 * SWITCH ON. Before a tool call that writes or shows model-written text is
 * run. Resolves `{ held: true }` when the call must NOT run: the caller
 * answers the model with ARTEFACT_HELD_RESULT. One moderation call, bounded
 * by OUTPUT_SCREEN_TIMEOUT_MS; flagged or failed holds the call, except a
 * `block: false` tool, which is only recorded. Never throws: if the gate
 * itself breaks, a blocking tool is held.
 */
export async function enforceToolArtefact(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  channel: 'chat' | 'voice' = 'chat',
): Promise<{ held: boolean }> {
  const spec = ARTEFACT_TOOLS[toolName];
  if (!spec) return { held: false };
  try {
    const text = artefactText(toolName, args);
    if (text === null) return { held: false };
    // About to wait for a moderation call: the participant's turn first.
    startPendingParticipantScreen(sessionId);
    const verdict = await screenOutputText(text, { sessionId });
    if (verdict.status === 'clean') return { held: false };
    if (!spec.block) {
      report({
        sessionId,
        channel: 'artefact',
        surface: toolName,
        outcome: verdict.status === 'failed' ? 'unscreened' : 'not_stored',
        // Recorded as what WOULD have happened: this tool is never held.
        shadow: true,
        verdict,
        text,
        detail: { exempt: 'never_blocked' },
      });
      return { held: false };
    }
    report({
      sessionId,
      channel: 'artefact',
      surface: toolName,
      outcome: 'not_stored',
      shadow: false,
      verdict,
      text,
      keepText: true,
    });
    if (verdict.status === 'flagged') {
      trackBackground(
        raiseAtLeastMedium(sessionId, channel, null).catch((err: unknown) =>
          log.error({ err }, '[output-guard] raising the session to medium failed'),
        ),
      );
    }
    return { held: true };
  } catch (err) {
    log.error({ err }, '[output-guard] the artefact gate failed; holding the call');
    return { held: spec.block };
  }
}

/**
 * A model-written text about to be STORED for the participant to see later,
 * outside a tool call (the session title). Resolves true when it may be
 * stored. Guard off: true at once (and, only with
 * output_content_guard_shadow on, a shadow screen in the background).
 * Guard on: both layers, at most one moderation call through the budget;
 * flagged or unscreenable resolves false and is recorded. Never throws.
 */
export async function mayStoreArtefact(sessionId: string, surface: string, text: string): Promise<boolean> {
  const enforce = outputContentGuardOn();
  try {
    if (typeof text !== 'string' || text.trim() === '') return true;
    if (!enforce) {
      shadowArtefact(sessionId, surface, text);
      return true;
    }
    startPendingParticipantScreen(sessionId);
    const verdict = await screenOutputText(text, { sessionId });
    if (verdict.status === 'clean') return true;
    report({
      sessionId,
      channel: 'artefact',
      surface,
      outcome: 'not_stored',
      shadow: false,
      verdict,
      text,
      keepText: true,
    });
    return false;
  } catch (err) {
    log.error({ err }, '[output-guard] the artefact screen failed');
    return !enforce;
  }
}
