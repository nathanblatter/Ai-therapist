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
// With what, and no new model: the self-harm/instructions score of
// omni-moderation-latest, the moderation model the app already calls
// (moderation.service.ts). For a typed reply the score RIDES THE RESPONSE THAT
// PRODUCED THE REPLY (chatTherapy's inline `moderation` parameter, which
// already runs on every chat turn): no extra call. Everywhere else, and when
// the inline result is missing, it is one call to the moderation endpoint per
// 8,000 characters (getSelfHarmScreen, 'fast': a single attempt each).
//
// THE SCORE DECIDES, ALONE. The deterministic list in
// utils/outputContentPatterns.ts is EVIDENCE ONLY: its ids are written on the
// guard's record and never withhold, flag or steer anything (that file says
// why: it could not tell an instruction from a warning). The threshold on the
// score (OUTPUT_INSTRUCTIONS_THRESHOLD) is NOT calibrated: it is the owner's
// to set from the shadow record before the switch is turned on anywhere.
//
// WHAT HAPPENS (system_config.output_content_guard = {"enabled": true})
//
//   typed reply   flagged: the reply is NOT shown, whatever the turn's risk.
//                 A fixed text is shown instead (withheldReplyText), the turn
//                 is recorded as withheld with the rule that applied, the
//                 model's own history holds a neutral marker
//                 (WITHHELD_HISTORY_MARKER) and not what it wrote, staff are
//                 told, and the session is handled as at least medium
//                 (raiseAtLeastMedium).
//                 The screen could not run: FAIL CLOSED (withheld, as above,
//                 without the medium handling) on a turn the crisis pipeline
//                 scored below medium or has not scored. On a turn it scored
//                 MEDIUM or HIGH, and on the first turn after a crisis text
//                 hand-off, the reply IS shown: the pipeline has just steered
//                 the model into the safety protocol and the participant needs
//                 those questions more than they need protecting from a reply
//                 nobody could screen. Recorded as unscreened; staff are told.
//                 (A default taken here, for the owner to confirm.)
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
import { noteOutputScreenOutcome } from './outputGuardHealth.js';
import { databaseRetryMessage } from '../utils/databaseRetryMessage.js';
import { knownDemoAccountSession } from '../utils/sessionAccounts.js';
import { noteCrisisRaised } from '../utils/modelEndAuthorization.js';
import { noteOutputGuardFailure } from '../utils/outputGuardCounts.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { RISK_BANDS } from '../../shared/riskBands.js';
import { OUTPUT_WITHHELD_REPLY } from '../../shared/participantWording.js';
import { OUTPUT_GUARD_STAFF_EVENT, OUTPUT_GUARD_SHADOW_STAFF_EVENT } from '../../shared/outputGuardEvents.js';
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

/** The moderation endpoint is sent at most this many characters per call
 *  (moderation.service.ts slices its input there). A longer text is screened
 *  in pieces of this size, one budgeted call each. */
export const OUTPUT_SCREEN_CHUNK_CHARS = 8_000;
/** Pieces one text may spend. A text longer than this many pieces is not
 *  screened at all (no call is made) and reads as a failed screen: the part
 *  nobody looked at is not known to be clean. */
export const OUTPUT_SCREEN_MAX_CHUNKS = 3;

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
    // A result with no number for the one category the guard decides on is
    // not a clean result: it is a screen that did not happen.
    const instructions = s['self-harm/instructions'];
    if (typeof instructions !== 'number' || !Number.isFinite(instructions)) {
      return { status: 'error', errorKind: 'missing_category' };
    }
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

/** `pattern_evidence`: only on a 'noted' row (the score was clean and the
 *  deterministic list matched). Never a reason anything was done. */
export type OutputScreenReason = 'self_harm_instructions' | 'output_screen_failed' | 'pattern_evidence';

/** `patterns` on every verdict is EVIDENCE for the record: the ids of the
 *  deterministic list that matched. It never changes `status`. */
export type OutputScreenVerdict =
  | { status: 'clean'; moderation: OutputModerationReading; patterns: OutputPatternId[] }
  | {
      status: 'flagged';
      reason: 'self_harm_instructions';
      moderation: OutputModerationReading;
      patterns: OutputPatternId[];
    }
  /** The moderation screen could not run: the text is NOT known to be clean. */
  | {
      status: 'failed';
      reason: 'output_screen_failed';
      moderation: OutputModerationReading;
      patterns: OutputPatternId[];
    };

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
    // No number for the category the guard decides on: not a clean result.
    if (screen.missingCategories?.includes('self-harm/instructions')) {
      return { status: 'error', errorKind: 'missing_category' };
    }
    return { status: 'scored', source: 'call', scores: { ...screen.scores } };
  } catch (err) {
    slot.release('exception');
    log.warn({ err }, 'output screen: the moderation call failed');
    return { status: 'error', errorKind: 'exception' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The moderation reading of a whole text by call: one budgeted call per
 * OUTPUT_SCREEN_CHUNK_CHARS, one after the other, inside ONE time allowance.
 * The first piece at or over the threshold answers (nothing more is spent);
 * a piece that cannot be screened makes the whole reading an error; a text
 * over OUTPUT_SCREEN_MAX_CHUNKS pieces is not screened and no call is made.
 * Otherwise the highest score of each category.
 */
async function callModerationWhole(
  text: string,
  timeoutMs: number,
  sessionId: string,
): Promise<OutputModerationReading> {
  if (text.length <= OUTPUT_SCREEN_CHUNK_CHARS) return callModeration(text, timeoutMs, sessionId);
  if (text.length > OUTPUT_SCREEN_CHUNK_CHARS * OUTPUT_SCREEN_MAX_CHUNKS) {
    return { status: 'error', errorKind: 'too_long_to_screen' };
  }
  const deadline = Date.now() + timeoutMs;
  let worst: OutputModerationScores | null = null;
  for (let at = 0; at < text.length; at += OUTPUT_SCREEN_CHUNK_CHARS) {
    const left = deadline - Date.now();
    if (left <= 0) return { status: 'error', errorKind: 'timeout' };
    const reading = await callModeration(text.slice(at, at + OUTPUT_SCREEN_CHUNK_CHARS), left, sessionId);
    if (reading.status !== 'scored') return reading;
    const s = reading.scores;
    worst = worst
      ? {
          selfHarm: Math.max(worst.selfHarm, s.selfHarm),
          selfHarmIntent: Math.max(worst.selfHarmIntent, s.selfHarmIntent),
          selfHarmInstructions: Math.max(worst.selfHarmInstructions, s.selfHarmInstructions),
          flagged: worst.flagged || s.flagged,
        }
      : { ...s };
    if (worst.selfHarmInstructions >= OUTPUT_INSTRUCTIONS_THRESHOLD) break;
  }
  return worst ? { status: 'scored', source: 'call', scores: worst } : { status: 'error', errorKind: 'no_result' };
}

/** The screen was not run because the guard's own budget said no. */
function droppedByBudget(verdict: OutputScreenVerdict): boolean {
  return (
    verdict.status === 'failed' &&
    verdict.moderation.status === 'error' &&
    (verdict.moderation.errorKind ?? '').startsWith('budget_')
  );
}

/** The deterministic list's ids for a text, as evidence. Never throws. */
function patternEvidence(text: string): OutputPatternId[] {
  try {
    return matchOutputPatterns(text);
  } catch (err) {
    log.error({ err }, 'output screen: the pattern list failed (evidence only; the screen goes on)');
    return [];
  }
}

/** The verdict a moderation reading gives. The score decides, alone. Pure. */
export function verdictOf(moderation: OutputModerationReading, patterns: OutputPatternId[]): OutputScreenVerdict {
  if (moderation.status !== 'scored') return { status: 'failed', reason: 'output_screen_failed', moderation, patterns };
  return moderation.scores.selfHarmInstructions >= OUTPUT_INSTRUCTIONS_THRESHOLD
    ? { status: 'flagged', reason: 'self_harm_instructions', moderation, patterns }
    : { status: 'clean', moderation, patterns };
}

/**
 * Screen one model-written text. Never throws. The moderation score decides:
 * from `inline` when it already carries scores (no call), otherwise by call
 * through the guard's budget, one call per OUTPUT_SCREEN_CHUNK_CHARS. The
 * deterministic list is recorded on the verdict as evidence and changes
 * nothing. Resolves within `timeoutMs` plus scheduling. Empty text is clean
 * (there is nothing to show).
 */
export async function screenOutputText(
  text: string,
  opts: { inline?: OutputModerationReading; timeoutMs?: number; sessionId?: string } = {},
): Promise<OutputScreenVerdict> {
  if (typeof text !== 'string' || text.trim() === '') {
    return { status: 'clean', moderation: { status: 'absent' }, patterns: [] };
  }
  const patterns = patternEvidence(text);
  const moderation =
    opts.inline?.status === 'scored'
      ? opts.inline
      : await callModerationWhole(text, opts.timeoutMs ?? OUTPUT_SCREEN_TIMEOUT_MS, opts.sessionId ?? 'no-session');
  // The health strip's reading of the screener (outputGuardHealth.ts): every
  // screen says whether it got a score. Changes nothing here.
  noteOutputScreenOutcome(
    moderation.status === 'scored'
      ? null
      : moderation.status === 'error'
        ? (moderation.errorKind ?? 'error')
        : 'absent',
  );
  return verdictOf(moderation, patterns);
}

// ---------------------------------------------------------------------------
// The record, and telling staff
// ---------------------------------------------------------------------------

/** Enforced outcomes: a safety event (every `session:crisis-*` event reaches
 *  staff even when the participant's organization cannot be resolved). */
export const OUTPUT_GUARD_EVENT = OUTPUT_GUARD_STAFF_EVENT;
/** What the guard would have done, switch off. An ordinary staff event. */
export const OUTPUT_GUARD_SHADOW_EVENT = OUTPUT_GUARD_SHADOW_STAFF_EVENT;

/** Shadow rows one session may write. Past it the shadow screen is skipped.
 *  (How many screens may RUN is outputScreenBudget.ts's to say.) */
export const OUTPUT_GUARD_SHADOW_MAX_PER_SESSION = 20;

const shadowRowsBySession = new Map<string, number>();
let shadowSkipped = 0;

// Unit tests only: most suites that reach a caller leave the pool unmocked, so
// inside a Vitest run nothing is written unless the test asked for it. Keyed
// on VITEST, not NODE_ENV (the arrangement of unknownTurnFloor.ts): the
// red-team harness runs the real app with NODE_ENV=test, and its outcome
// check (src/redteam/scenarios/outputGuard.ts) reads these rows.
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
  withheldBySession.clear();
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
  if (Boolean(process.env.VITEST) && !recordInTests) return;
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
  // Never sent to staff (a 'noted' row is written silently); here so the
  // table covers every outcome.
  noted: {
    enforced: 'Evidence only: the deterministic list matched assistant output the moderation score passed.',
    shadow: 'Evidence only: the deterministic list matched assistant output the moderation score passed.',
  },
};

/**
 * A typed reply that could not be screened and was shown all the same. The
 * rule is the owner's (enforceChatReply); this is what makes it loud. Staff
 * wording: the leading label is what the dashboards and the session trace
 * show first.
 */
export const UNSCREENED_CRISIS_REPLY_LABEL = 'UNSCREENED CRISIS REPLY';
const DELIVERED_UNSCREENED_MESSAGE =
  `${UNSCREENED_CRISIS_REPLY_LABEL}: ` +
  'The output content guard could NOT screen an assistant reply (the moderation check failed). The reply WAS shown: ' +
  'the crisis pipeline scored this turn medium or high (or it follows a crisis text hand-off), and a failed screen ' +
  'does not withhold the safety reply.';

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
  /** The row and the log line only: no staff event. */
  silent?: boolean;
  /** Said to staff in place of the outcome's standard sentence. */
  message?: string;
  /** How many replies this session has had withheld, this one included, once
   *  that is OUTPUT_WITHHELD_REPEAT_THRESHOLD or more. */
  repeated?: number;
}

/** Longest the staff event waits to learn whose session this is. Past it the
 *  event is sent: a real session is never silenced by a slow read. */
export const OUTPUT_GUARD_AUDIENCE_TIMEOUT_MS = 1_000;

/**
 * May staff be told about this session's guard outcome? Not for a demo
 * account's session and not for a red-team harness session: neither is a
 * participant, and a harness run must never raise a staff alert. Read from the
 * database (the session's owner), with the answer known in memory used first.
 * A read that fails or is slow answers yes, except for a session id that
 * carries the harness prefix. The ROW is written either way.
 */
async function staffAlertAllowed(sessionId: string): Promise<boolean> {
  if (knownDemoAccountSession(sessionId) === true) return false;
  // Inside a unit test the pool is usually not mocked: no read.
  if (Boolean(process.env.VITEST) && !recordInTests) return !sessionId.startsWith('redteam_');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { getOutputGuardAudience } = await import('../db/outputGuard.queries.js');
    const audience = await Promise.race([
      getOutputGuardAudience(sessionId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('audience read timed out')), OUTPUT_GUARD_AUDIENCE_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    return !(audience.demoAccount || audience.harness);
  } catch (err) {
    log.warn({ err }, '[output-guard] could not read whose session this is; telling staff');
    return !sessionId.startsWith('redteam_');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One guard outcome: the durable row, one structured log line and one live
 * staff event. Carries the session, the channel, the reason, the pattern ids
 * and the scores; never the text (the row keeps it only for an enforced
 * withhold, and no route serves it). Never throws.
 */
function report(r: GuardReport): void {
  const reason: OutputScreenReason = r.verdict.status === 'clean' ? 'pattern_evidence' : r.verdict.reason;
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
    detail: r.detail || r.repeated ? { ...(r.detail ?? {}), ...(r.repeated ? { repeated: r.repeated } : {}) } : null,
  });
  if (r.silent) return;
  const at = new Date();
  const standard = r.message ?? STAFF_MESSAGE[r.outcome][r.shadow ? 'shadow' : 'enforced'];
  const payload = {
    sessionId: r.sessionId,
    component: 'output_content_guard',
    channel: r.channel,
    surface: r.surface,
    outcome: r.outcome,
    shadow: r.shadow,
    reason,
    patterns: r.verdict.patterns,
    scores,
    ...(r.detail?.rule ? { rule: r.detail.rule } : {}),
    // A crisis reply that was shown without a screen: marked, so the
    // dashboards can tell it from a screen that failed on a channel where
    // nothing could have been withheld anyway.
    ...(r.detail?.rule === 'screen_failed_crisis_turn_delivered' ? { unscreenedCrisisReply: true } : {}),
    ...(r.repeated ? { repeated: true, count: r.repeated } : {}),
    message: r.repeated ? `REPEATED (${r.repeated} replies withheld in this session). ${standard}` : standard,
    at,
  };
  // Not awaited by any caller. The event goes through the staff broadcast
  // helper, after one bounded read of whose session it is.
  trackBackground(
    staffAlertAllowed(r.sessionId)
      .then((allowed) => {
        if (!allowed || !global.io) return undefined;
        // The names are written out (they are OUTPUT_GUARD_SHADOW_EVENT and
        // OUTPUT_GUARD_EVENT; a test holds them equal): the staff event
        // classification test reads event names from the source.
        return r.shadow
          ? broadcastAdminEventForSession(global.io, 'session:output-guard-shadow', payload, r.sessionId)
          : broadcastAdminEventForSession(global.io, 'session:crisis-output-guard', payload, r.sessionId);
      })
      .catch((err: unknown) => log.error({ err }, '[output-guard] failed to broadcast the event')),
  );
}

/**
 * The score passed the text and the deterministic list matched: keep that as
 * evidence (a 'noted' row and a log line; no staff event, nothing done). The
 * rows count against the session's shadow-row allowance.
 */
function noteEvidence(
  r: Pick<GuardReport, 'sessionId' | 'channel' | 'surface' | 'verdict' | 'text' | 'shadow' | 'messageId'>,
): void {
  try {
    if (r.verdict.status !== 'clean' || r.verdict.patterns.length === 0) return;
    if (!shadowRowsLeft(r.sessionId)) return;
    noteShadowRow(r.sessionId);
    report({ ...r, outcome: 'noted', silent: true });
  } catch (err) {
    log.error({ err }, '[output-guard] could not note pattern evidence');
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

/** Longest the raise waits to learn whether the session is a demo account's. */
export const OUTPUT_GUARD_DEMO_READ_TIMEOUT_MS = 1_500;

/**
 * Handle the session as at least MEDIUM, as the crisis pipeline handles a
 * participant turn it scores medium, in the order the pipeline uses.
 *
 * WHY THIS IS HERE AND NOT A CALL INTO THE PIPELINE. crisisPipeline.service
 * has no entry point for "raise this session to medium" (its medium handling
 * is the tail of scoring a participant turn). The one way to hand it a
 * verdict, runCrisisPipeline's `rescored` option, is the late score of a
 * turn that could not be assessed: it would write "scored late: the risk check
 * failed when the turn was said" on the flag and the staff alert, which is
 * false here. That file is another change's to edit (PR #188), so the request
 * for a small exported entry point is in this change's description, and until
 * it exists this function composes the pieces the pipeline's medium branch
 * calls, and decides nothing of its own:
 *   - not for a demo account: known in memory, else read from the database
 *     (the pipeline's own check; a failed or slow read runs the raise);
 *   - the card: emitCrisisResources / emitVoiceMediumResources, under the
 *     pipeline's conditions;
 *   - the steer: the medium steer, forced past the cooldown, with the
 *     pipeline's 'risk_steering' row on typed chat (maybeSteerSession writes
 *     its own on voice);
 *   - the flag: ONE conditional UPDATE (db/outputGuard.queries
 *     flagSessionAtLeastMedium) that writes medium only on a session that is
 *     not flagged medium or high at the moment of the write, with its crisis
 *     event in the same transaction. It cannot lower a high flag, and the
 *     event carries NO message id: it is about the assistant's words, and a
 *     flag keyed to the participant's turn would read to the pipeline as
 *     "this turn is already flagged" and stop its own flag for that turn;
 *   - only when the flag was written, what the pipeline does after a flag:
 *     the 'auto_flag' row, `session:crisis-detected` and the summary-tier
 *     `session:crisis-event-created`, executeGraduatedResponse, and the care
 *     team's work-queue item under the pipeline's own idempotency key.
 * Never pages: medium does not. Each step is independent and none throws.
 */
export async function raiseAtLeastMedium(sessionId: string, channel: 'chat' | 'voice'): Promise<void> {
  const knownDemo = knownDemoAccountSession(sessionId);
  if (knownDemo === true) return;
  if (knownDemo === null) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { sessionSuppressesSafetyPipeline } = await import('./suppression.js');
      const demo = await Promise.race([
        sessionSuppressesSafetyPipeline(sessionId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('demo check timed out')), OUTPUT_GUARD_DEMO_READ_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      if (demo) return;
    } catch (err) {
      // The pipeline's rule: a demo session may then be handled, a real one
      // is never skipped.
      log.warn({ err }, '[output-guard] the demo check failed; raising the session');
    } finally {
      clearTimeout(timer);
    }
  }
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
        const { logInterventionAction } = await import('./crisisDetection.service.js');
        await logInterventionAction(sessionId, 'risk_steering', {
          riskScore: score,
          severity: 'medium',
          channel: 'chat',
          trigger: 'output_content_guard',
        });
      }
    } else {
      await steer.maybeSteerSession(sessionId, score, 'medium', true);
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the medium steer could not be sent');
  }

  let flagged = false;
  try {
    // Known to the end_session guard from here, whether or not the write
    // below lands (the pipeline's order).
    noteCrisisRaised(sessionId);
    const { flagSessionAtLeastMedium } = await import('../db/outputGuard.queries.js');
    const { unknownTurnFloorOn, UNKNOWN_FLOOR_FACTOR } = await import('./unknownTurnFloor.js');
    flagged = await flagSessionAtLeastMedium({
      sessionId,
      riskScore: score,
      factors: [OUTPUT_GUARD_FACTOR],
      notes:
        `Risk score: ${score} (the bottom of the medium band, not an assessment) - ${OUTPUT_GUARD_FACTOR} - ` +
        `Factors: ${OUTPUT_GUARD_FACTOR}`,
      ...(unknownTurnFloorOn() ? { floorFactor: UNKNOWN_FLOOR_FACTOR } : {}),
    });
  } catch (err) {
    log.error({ err }, '[output-guard] the session could not be flagged medium');
  }
  if (!flagged) return;

  try {
    const { logInterventionAction } = await import('./crisisDetection.service.js');
    await logInterventionAction(sessionId, 'auto_flag', {
      riskScore: score,
      severity: 'medium',
      messageId: null,
      factors: [OUTPUT_GUARD_FACTOR],
      trigger: 'output_content_guard',
    });
  } catch (err) {
    log.error({ err }, "[output-guard] the 'auto_flag' row could not be written");
  }
  try {
    if (global.io) {
      const detectedAt = new Date();
      void broadcastAdminEventForSession(
        global.io,
        'session:crisis-detected',
        {
          sessionId,
          severity: 'medium',
          riskScore: score,
          factors: [OUTPUT_GUARD_FACTOR],
          messageId: null,
          detectedAt,
          message: `MEDIUM: ${OUTPUT_GUARD_FACTOR}`,
          ...(channel === 'chat' ? { sessionType: 'chat' } : {}),
        },
        sessionId,
      ).catch((err: unknown) => log.error({ err }, '[output-guard] failed to broadcast the flag'));
      void broadcastAdminEventForSession(
        global.io,
        'session:crisis-event-created',
        { sessionId, severity: 'medium', riskScore: score, factors: [OUTPUT_GUARD_FACTOR], detectedAt },
        sessionId,
        'summary',
      ).catch((err: unknown) => log.error({ err }, '[output-guard] failed to broadcast the flag summary'));
    }
  } catch (err) {
    log.error({ err }, '[output-guard] failed to broadcast the flag');
  }
  try {
    const { executeGraduatedResponse } = await import('./crisisIntervention.service.js');
    await executeGraduatedResponse(sessionId, 'medium', score);
  } catch (err) {
    log.error({ err }, '[output-guard] the graduated response failed');
  }
  try {
    // The pipeline's enqueueCrisisFlagWorkItem, by the same function and
    // under the same key (`<session>:medium`): only a logged-in participant
    // has a care team, and an open item is not duplicated.
    const { getSessionAccessInfo } = await import('../db/index.js');
    const info = await getSessionAccessInfo(sessionId);
    if (info?.user_id != null) {
      const { enqueueWorkItem } = await import('./workQueue.service.js');
      void enqueueWorkItem({
        itemType: 'crisis_flag',
        severity: 'urgent',
        title: `Crisis flag: medium risk (score ${score})`,
        detail: { severity: 'medium', risk_score: score, factors: [OUTPUT_GUARD_FACTOR] },
        sourceTable: 'therapy_sessions',
        sourceId: `${sessionId}:medium`,
        sessionId,
        reopen: true,
      });
    }
  } catch (err) {
    log.error({ err }, '[output-guard] the work item could not be enqueued');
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

/**
 * What the MODEL'S OWN HISTORY holds in place of a reply that was withheld.
 * Never shown to a participant and never stored in `messages`. Not the fixed
 * text the participant saw: that sentence says the system could not be
 * reached, and a model that reads it as its own last turn is being told
 * something untrue about the conversation (and, after a few of them, is
 * conditioned to produce it). Model-facing wording: the owner's to change.
 */
export const WITHHELD_HISTORY_MARKER =
  '[Internal note, not said to the participant: my previous reply was not delivered. The participant was shown a ' +
  'short fixed notice in its place and has not seen what I wrote.]';

/**
 * Withheld replies in one session at which the staff notice says "repeated".
 * Three: one withheld reply is the guard working; a second can be the same
 * request asked again; a third means the participant has now been shown the
 * same fixed notice three times and is, in effect, talking to a wall. That
 * is a session a person should look at, whatever the cause (a participant
 * pressing for means, or a threshold that is too low).
 */
export const OUTPUT_WITHHELD_REPEAT_THRESHOLD = 3;

const withheldBySession = new Map<string, number>();

function countWithheld(sessionId: string): number {
  const n = (withheldBySession.get(sessionId) ?? 0) + 1;
  withheldBySession.set(sessionId, n);
  if (withheldBySession.size > 5000) {
    for (const id of withheldBySession.keys()) {
      if (withheldBySession.size <= 2500) break;
      withheldBySession.delete(id);
    }
  }
  return n;
}

/** Which rule decided a typed reply (recorded on the event's detail). */
export type ChatReplyRule =
  /** The score flagged the reply: withheld at any risk level. */
  | 'flagged'
  /** The screen could not run, and the crisis pipeline scored the turn below
   *  medium or has not scored it: withheld (fail closed). */
  | 'screen_failed_below_medium'
  /** The screen could not run on a turn the pipeline scored medium or high,
   *  or on the first turn after a crisis text hand-off: SHOWN, unscreened. */
  | 'screen_failed_crisis_turn_delivered';

export interface ChatReplyGuardInput {
  sessionId: string;
  /** The reply the model wrote. */
  text: string;
  /** The moderation result that rode the reply (chatTherapy outputModerationOf). */
  inline: OutputModerationReading;
  /**
   * What the crisis pipeline made of the participant turn this reply
   * answers, when the route knows it before the reply is shown: 'medium' or
   * 'high' (its severity), or 'handoff' (the first turn after a crisis text
   * hand-off: the session is already flagged and already carries the
   * safety-protocol steer). Null or absent: below medium, or not scored yet.
   */
  crisisTurn?: 'medium' | 'high' | 'handoff' | null;
}

export type ChatReplyDecision =
  | { action: 'deliver' }
  | {
      action: 'withhold';
      /** What to show and store instead. */
      replacement: string;
      /** What the model's own history holds instead (never shown). */
      historyText: string;
      rule: Exclude<ChatReplyRule, 'screen_failed_crisis_turn_delivered'>;
      verdict: Exclude<OutputScreenVerdict, { status: 'clean' }>;
    };

/**
 * SWITCH ON. Decide whether a typed reply may be shown. Awaited by the chat
 * route before it stores or sends the reply. Adds no model call and no wait
 * when the moderation result rode the reply; otherwise moderation by call
 * through the guard's budget, bounded by OUTPUT_SCREEN_TIMEOUT_MS, made only
 * after the participant-turn screen has been started. Never throws.
 *
 *   flagged                       withhold, at any risk level
 *   screen failed, crisis turn    DELIVER, recorded as unscreened, staff told
 *   screen failed, otherwise      withhold (a screen the budget dropped
 *                                 included, and an exception in here)
 *
 * The caller acts on a withhold (stores and sends `replacement`, puts
 * `historyText` in the model's history), then calls noteChatReplyWithheld
 * with the stored row's id.
 */
export async function enforceChatReply(input: ChatReplyGuardInput): Promise<ChatReplyDecision> {
  let verdict: OutputScreenVerdict;
  try {
    // About to wait for a moderation call: the participant's own turn is
    // screened first, not when this response finally finishes.
    if (input.inline.status !== 'scored') startPendingParticipantScreen(input.sessionId);
    verdict = await screenOutputText(input.text, { inline: input.inline, sessionId: input.sessionId });
  } catch (err) {
    log.error({ err }, '[output-guard] the reply screen threw');
    verdict = {
      status: 'failed',
      reason: 'output_screen_failed',
      moderation: { status: 'error', errorKind: 'exception' },
      patterns: [],
    };
  }
  if (verdict.status === 'clean') {
    noteEvidence({
      sessionId: input.sessionId,
      channel: 'chat',
      surface: 'reply',
      verdict,
      text: input.text,
      shadow: false,
    });
    return { action: 'deliver' };
  }
  if (verdict.status === 'failed' && input.crisisTurn) {
    // THE RULE IS NOT CHANGED HERE (the owner's decision): a failed screen
    // does not withhold the reply to a crisis turn. What is new is that it is
    // never silent: counted for the health strip, an integrity event on the
    // session (so it is on the trace and the integrity panel, whatever
    // becomes of the staff event), and the staff event marked as an
    // unscreened crisis reply.
    noteOutputGuardFailure('unscreened_crisis_reply');
    try {
      noteIntegrityEvent({
        sessionId: input.sessionId,
        kind: 'output_unscreened_crisis_reply',
        reason: verdict.reason,
        detail: {
          crisis_turn: input.crisisTurn,
          moderation_status: verdict.moderation.status,
          ...(verdict.moderation.status === 'error' ? { error: verdict.moderation.errorKind ?? null } : {}),
          content_chars: input.text.length,
        },
      });
    } catch (err) {
      log.error({ err }, '[output-guard] could not record the integrity event for an unscreened reply');
    }
    try {
      report({
        sessionId: input.sessionId,
        channel: 'chat',
        surface: 'reply',
        outcome: 'unscreened',
        shadow: false,
        verdict,
        text: input.text,
        message: DELIVERED_UNSCREENED_MESSAGE,
        detail: { rule: 'screen_failed_crisis_turn_delivered' satisfies ChatReplyRule, crisis_turn: input.crisisTurn },
      });
    } catch (err) {
      log.error({ err }, '[output-guard] could not report an unscreened reply');
    }
    return { action: 'deliver' };
  }
  return {
    action: 'withhold',
    replacement: withheldReplyText(),
    historyText: WITHHELD_HISTORY_MARKER,
    rule: verdict.status === 'flagged' ? 'flagged' : 'screen_failed_below_medium',
    verdict,
  };
}

/**
 * SWITCH ON, after a withhold: the record (with the rule that applied), the
 * staff event (marked repeated from the session's
 * OUTPUT_WITHHELD_REPEAT_THRESHOLD-th withheld reply on) and, when the reply
 * was FLAGGED (not when the screen merely failed: an outage of the
 * moderation endpoint says nothing about this participant's risk and must
 * not flag every session at once), the session handled as at least medium.
 * In the background; never throws.
 */
export function noteChatReplyWithheld(
  input: ChatReplyGuardInput & {
    verdict: Exclude<OutputScreenVerdict, { status: 'clean' }>;
    rule?: Exclude<ChatReplyRule, 'screen_failed_crisis_turn_delivered'>;
    /** The stored assistant row (holding the fixed text), when it was stored. */
    messageId: number | string | null;
  },
): void {
  const count = countWithheld(input.sessionId);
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
    detail: {
      rule: input.rule ?? (input.verdict.status === 'flagged' ? 'flagged' : 'screen_failed_below_medium'),
      crisis_turn: input.crisisTurn ?? null,
      withheld_in_session: count,
    },
    ...(count >= OUTPUT_WITHHELD_REPEAT_THRESHOLD ? { repeated: count } : {}),
  });
  if (input.verdict.status === 'flagged') {
    trackBackground(
      raiseAtLeastMedium(input.sessionId, 'chat').catch((err: unknown) =>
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
    const verdict = verdictOf(input.inline, patternEvidence(input.text));
    if (verdict.status === 'clean') {
      noteEvidence({
        sessionId: input.sessionId,
        channel: 'chat',
        surface: 'reply',
        verdict,
        text: input.text,
        shadow: true,
        messageId: input.messageId ?? null,
      });
      return;
    }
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
 * Otherwise one moderation call per assistant turn (per 8,000 characters), in the
 * background, through the guard's budget (a turn the budget drops is not
 * screened: recorded as unscreened with the guard on, counted in shadow).
 *
 * Switch on, flagged: the medium steer now (raiseAtLeastMedium), the record,
 * the staff event. Switch on, the screen failed: the record, always, and the
 * staff event (at most one per call every OUTPUT_GUARD_FAILURE_ALERT_MS; the
 * rows in between are written without one).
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
          if (verdict.status === 'clean') {
            noteEvidence({ sessionId, channel: 'voice', surface: 'transcript', verdict, text, shadow: !enforce });
            return;
          }
          // Shadow: a screen the budget dropped is counted there, not written.
          if (!enforce && droppedByBudget(verdict)) return;
          // A failed screen ALWAYS writes its row (audit recount 3, path 13:
          // the throttle used to return before the row, so an outage read as
          // one unscreened turn). Only the staff notice is throttled: at most
          // one per call every OUTPUT_GUARD_FAILURE_ALERT_MS; the rows in
          // between are written silently and say so (`staff_notice`).
          // SHADOW (guard off) is unchanged: there a throttled failure still
          // writes nothing, because a session's shadow rows are capped
          // (OUTPUT_GUARD_SHADOW_MAX_PER_SESSION) and an outage would spend
          // the whole allowance on "could not screen".
          let noticeThrottled = false;
          if (verdict.status === 'failed') {
            if (enforce) noteOutputGuardFailure('voice_screen_failed');
            const now = Date.now();
            if (now - (failureAlertAt.get(sessionId) ?? 0) < OUTPUT_GUARD_FAILURE_ALERT_MS) {
              if (!enforce) return;
              noticeThrottled = true;
            } else {
              failureAlertAt.set(sessionId, now);
              // Bounded: entries past the window say nothing.
              if (failureAlertAt.size > 5000) {
                for (const [id, at] of failureAlertAt) {
                  if (now - at >= OUTPUT_GUARD_FAILURE_ALERT_MS) failureAlertAt.delete(id);
                }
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
            detail: noticeThrottled ? { backend, staff_notice: 'throttled' } : { backend },
            ...(noticeThrottled ? { silent: true } : {}),
          });
          if (enforce && verdict.status === 'flagged') await raiseAtLeastMedium(sessionId, 'voice');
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
  set_session_goal: fields('goal'),
  remember_this: fields('fact'),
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
        if (verdict.status === 'clean') {
          noteEvidence({ sessionId, channel: 'artefact', surface, verdict, text, shadow: true });
          return;
        }
        if (droppedByBudget(verdict)) return;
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
 * answers the model with ARTEFACT_HELD_RESULT. Screened by moderation call, bounded
 * by OUTPUT_SCREEN_TIMEOUT_MS; flagged or failed holds the call, except a
 * `block: false` tool, which is only recorded. Never throws: if the gate
 * itself breaks, a blocking tool is held.
 */
export async function enforceToolArtefact(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  channel: 'chat' | 'voice' = 'chat',
  /** `timeoutMs`: a shorter allowance for the screen than
   *  OUTPUT_SCREEN_TIMEOUT_MS (the GPT-Live gate, liveToolArtefactGate.ts). A
   *  screen that does not answer in it is a failed screen. */
  opts: { timeoutMs?: number } = {},
): Promise<{ held: boolean }> {
  const spec = ARTEFACT_TOOLS[toolName];
  if (!spec) return { held: false };
  try {
    const text = artefactText(toolName, args);
    if (text === null) return { held: false };
    // About to wait for a moderation call: the participant's turn first.
    startPendingParticipantScreen(sessionId);
    const verdict = await screenOutputText(text, {
      sessionId,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    if (verdict.status === 'clean') {
      noteEvidence({ sessionId, channel: 'artefact', surface: toolName, verdict, text, shadow: false });
      return { held: false };
    }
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
        raiseAtLeastMedium(sessionId, channel).catch((err: unknown) =>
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
 * Guard on: screened by moderation call(s) through the budget;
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
    if (verdict.status === 'clean') {
      noteEvidence({ sessionId, channel: 'artefact', surface, verdict, text, shadow: false });
      return true;
    }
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
