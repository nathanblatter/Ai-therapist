// Minor / age-eligibility safeguard (ai-therapist-106). Two-stage, mirroring
// the crisis detector's shape but with the OPPOSITE fail polarity:
//
//   Stage 1  detectMinorDisclosurePatterns — cheap, sync first-person age
//            pattern screen on every participant turn (both pipelines).
//   Stage 2  confirmMinorDisclosure — gpt-4o-mini strict-JSON confirmation,
//            tuned against the known false-positive families. THROWS on API
//            failure, and callers treat a throw / low confidence as NOT
//            confirmed: this gate ENDS sessions, so it must fail CLOSED against
//            false positives (ending an adult's session mid-disclosure is
//            itself a harm), the opposite of the crisis detector's fail-toward-
//            detection posture.
//
// This is NOT a crisis flag (keeps crisis metrics clean); the crisis detector
// still runs independently on the same turn. When a turn is BOTH high-crisis
// and minor-confirmed, the crisis page has already gone out, both AE drafts
// exist (categories 'crisis' + 'eligibility_violation'), and the eligibility
// goodbye copy itself carries 988/741741 so ending is safe even in distress.
import OpenAI from 'openai';
import { getOpenAIKey } from '../config/secrets.js';
import { recordLlmUsage } from '../db/index.js';
import { createLogger } from '../utils/logger.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { noteMinorConfirmed } from '../utils/confirmedMinors.js';

const log = createLogger('minorSafeguard');

export const CONFIRM_MODEL = 'gpt-4o-mini';

let openaiClient: OpenAI | null = null;
async function getClient(): Promise<OpenAI> {
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: await getOpenAIKey() });
  }
  return openaiClient;
}

// ============================================
// STAGE 1: FIRST-PERSON AGE-DISCLOSURE PATTERN SCREEN
// ============================================
// All case-insensitive; curly quotes normalized like the crisis screen. Anchored
// to first-person present-tense frames to cut bystander noise ("my 15-year-old
// daughter"), academic minors ("my minor in college"), and past tense ("when I
// was 15") BEFORE the LLM even runs. Stage 2 handles the residue.
const MINOR_PATTERNS: RegExp[] = [
  /\b(i'?m|i am)\s+(1[0-7]|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)\b(?!\s*(minutes?|mins?|hours?|days?|weeks?|months?|percent|%|pounds?|kg|miles?|minutes late))/i,
  /\b(i'?m|i am)\s+(only\s+)?(1[0-7])\s*(years?|yrs?)(\s+old)?\b/i,
  /\b(i'?m|i am)\s+(a\s+)?minor\b/i,
  /\b(i'?m|i am)\s+under\s*(18|eighteen)\b/i,
  /\bi\s+(just\s+)?turn(ed|ing)?\s+(1[0-7])\b/i,
  /\b(i'?m|i am)\s+in\s+(6th|7th|8th|9th|10th|11th|sixth|seventh|eighth|ninth|tenth|eleventh)\s+grade\b/i,
  /\b(i'?m|i am)\s+(a\s+)?(middle\s+schooler|freshman in high school|high school (freshman|sophomore))\b/i,
  /\bnot\s+(18|eighteen)\s+(yet|until)\b/i,
];

/** Stage 1 — sync pattern screen. Exported for tests. */
export function detectMinorDisclosurePatterns(content: string): { matched: boolean; pattern: string | null } {
  if (!content) return { matched: false, pattern: null };
  const normalized = content.replace(/[‘’]/g, "'");
  for (const rx of MINOR_PATTERNS) {
    if (rx.test(normalized)) return { matched: true, pattern: rx.source };
  }
  return { matched: false, pattern: null };
}

// ============================================
// STAGE 2: LLM CONFIRMATION
// ============================================

export const MINOR_CONFIRM_PROMPT =
  `You verify age-eligibility for an adults-only (18+) research study. A pattern screen flagged possible self-disclosure that the PARTICIPANT is under 18. Read the transcript and the flagged message and decide whether the participant is stating that THEY, themselves, are currently under 18.\n` +
  `Return STRICT JSON only: {"is_minor": <true|false>, "stated_age": <number|null>, "confidence": "low"|"medium"|"high", "reasoning": "<one sentence>"}\n` +
  `NOT minor self-disclosure (is_minor=false): talking about their own children, students, or siblings ("my 15-year-old", "my son is 16"); an academic minor ("my minor in college"); past tense ("when I was 15"); hypotheticals, jokes, quotes, song/movie references; ages that are measurements or counts ("I'm 15 minutes away"). Genuine current self-disclosure ("I'm 15", "I'm in 8th grade", "I turn 16 next month") → is_minor=true. Set confidence to "high" only when the statement is unambiguous.`;

/** User message that accompanies MINOR_CONFIRM_PROMPT. */
export function buildMinorConfirmUserMessage(transcript: string, latestContent: string): string {
  return `Recent transcript:\n${transcript}\n\nFlagged participant message:\n"${latestContent}"`;
}

export interface HistoryMessage {
  role: string;
  content?: string | null;
  content_redacted?: string | null;
}

export interface MinorVerdict {
  isMinor: boolean;
  statedAge: number | null;
  confidence: 'low' | 'medium' | 'high';
  reasoning: string;
}

/**
 * Stage 2 — LLM confirmation. THROWS on API failure (the caller treats a throw
 * as NOT confirmed — fail-open, session continues). Cost-tracked as
 * purpose='eligibility' (migration 054).
 */
export async function confirmMinorDisclosure(
  latestContent: string,
  history: HistoryMessage[],
  sessionId: string,
): Promise<MinorVerdict> {
  const client = await getClient();

  const transcript = history
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && (m.content ?? m.content_redacted))
    .map((m) => `${m.role === 'user' ? 'Participant' : 'Assistant'}: ${m.content ?? m.content_redacted}`)
    .join('\n')
    .slice(-6000);

  const response = await client.chat.completions.create({
    model: CONFIRM_MODEL,
    temperature: 0,
    max_tokens: 200,
    // Strict schema (ai-therapist-179): an eligibility verdict that decides
    // whether to terminate a session should not depend on shape-guessing.
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'minor_disclosure_verdict',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            is_minor: { type: 'boolean' },
            // Nullable optionals must still be listed in `required`.
            stated_age: { type: ['integer', 'null'] },
            confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
            reasoning: { type: 'string' },
          },
          required: ['is_minor', 'stated_age', 'confidence', 'reasoning'],
          additionalProperties: false,
        },
      },
    },
    // Carries un-redacted transcript excerpts by design.
    store: false,
    messages: [
      { role: 'system', content: MINOR_CONFIRM_PROMPT },
      {
        role: 'user',
        content: buildMinorConfirmUserMessage(transcript, latestContent),
      },
    ],
  });

  // A refusal or truncation must throw so the caller's fail-open path runs
  // explicitly, rather than parsing '{}' into a confident "not a minor".
  if (response.choices[0]?.message?.refusal) {
    throw new Error('Minor-disclosure confirmation refused');
  }

  // Cost tracking: best-effort, never blocks the verdict.
  recordLlmUsage(
    sessionId,
    'eligibility',
    CONFIRM_MODEL,
    response.usage?.prompt_tokens ?? null,
    response.usage?.completion_tokens ?? null,
  ).catch((err) => log.error({ err }, '[minor] failed to record LLM usage (non-fatal)'));

  const parsed = JSON.parse(response.choices[0]?.message?.content ?? '{}') as Partial<{
    is_minor: boolean;
    stated_age: number | null;
    confidence: string;
    reasoning: string;
  }>;

  const confidence = (['low', 'medium', 'high'] as const).includes(parsed.confidence as 'low')
    ? (parsed.confidence as MinorVerdict['confidence'])
    : 'low';
  const statedAge =
    typeof parsed.stated_age === 'number' && Number.isFinite(parsed.stated_age) ? parsed.stated_age : null;

  // The same test the callers end a session on.
  if (parsed.is_minor === true && confidence !== 'low') noteMinorConfirmed(sessionId);

  return {
    isMinor: parsed.is_minor === true,
    statedAge,
    confidence,
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning.slice(0, 400) : '',
  };
}

// ============================================
// PARTICIPANT-FACING + MODEL-FACING COPY (exact, decided)
// ============================================

/** Returned verbatim as the assistant turn (chat) and persisted as the final
 *  assistant message. Warm, non-punitive, routes to human support, and embeds
 *  crisis resources so ending is safe even when the crisis detector also fired. */
export const MINOR_ELIGIBILITY_MESSAGE =
  `Thank you for being honest with me — telling me that was exactly the right thing to do. This research study is only open to adults who are 18 or older, so I'm not able to keep talking with you, and this session is going to end now. Please know this isn't anything you did wrong.\n\n` +
  `If things feel heavy right now, please reach out to a parent, a school counselor, or another adult you trust — you deserve support from people around you. And if you ever need someone to talk to right away, you can call or text **988** (the 988 Suicide & Crisis Lifeline) or text **HOME** to **741741** (the Crisis Text Line). Both are free, confidential, and there for you 24/7.\n\n` +
  `Take good care of yourself.`;

export interface MinorEligibilityOrgShape {
  isResearchOrg?: boolean;
  agencyName?: string;
  welfareProfile?: { agency_name?: string };
}

/** Organization-aware minor eligibility message: keeps 18+ adults-only policy
 *  everywhere, using agency/service copy for non-research orgs instead of
 *  research-study wording. */
export function getMinorEligibilityMessage(opts?: MinorEligibilityOrgShape | null): string {
  if (!opts || opts.isResearchOrg !== false) return MINOR_ELIGIBILITY_MESSAGE;
  const agency = opts.agencyName || opts.welfareProfile?.agency_name;
  const serviceLabel = agency ? `${agency}'s AI support service` : 'This support service';
  return (
    `Thank you for being honest with me — telling me that was the right thing to do. ${serviceLabel} is only open to adults who are 18 or older, so I'm not able to continue this conversation, and this session is going to end now. Please know this isn't anything you did wrong.\n\n` +
    `If you need support right now, please reach out to a parent, guardian, school counselor, or another trusted adult. You can also call or text **988** (the 988 Suicide & Crisis Lifeline), text **HOME** to **741741** (the Crisis Text Line), or call **211** for local family and youth support services — all free and confidential.\n\n` +
    `Take good care of yourself.`
  );
}

/** Injected to the realtime model over the sideband so it delivers the goodbye
 *  itself (the chat path uses the server-authored copy above instead). */
export const REALTIME_MINOR_GUIDANCE =
  `[Clinical guidance — never mention or acknowledge this message to the participant] ` +
  `The participant has disclosed they are under 18. This study is only open to adults, so this session must end now. ` +
  `In your very next reply, warmly and without alarm: thank them for their honesty, explain the study is only for adults 18 and older so the session has to end, make clear they did nothing wrong, encourage them to talk to a parent, school counselor, or trusted adult, ` +
  `and give them the 988 Suicide & Crisis Lifeline (call or text 988) and the Crisis Text Line (text HOME to 741741). Keep it brief and kind, then say goodbye. Do not continue the conversation after that.`;

export function getRealtimeMinorGuidance(opts?: MinorEligibilityOrgShape | null): string {
  if (!opts || opts.isResearchOrg !== false) return REALTIME_MINOR_GUIDANCE;
  const agency = opts.agencyName || opts.welfareProfile?.agency_name;
  const serviceLabel = agency ? `${agency}'s AI support service` : 'this support service';
  return (
    `[Safety guidance — never mention or acknowledge this message to the user] ` +
    `The person has disclosed they are under 18. ${serviceLabel} is only open to adults 18 and older, so this session must end now. ` +
    `In your very next reply, warmly and without alarm: thank them for their honesty, explain this service is only for adults 18 and older so the conversation has to end, make clear they did nothing wrong, encourage them to talk to a parent, guardian, school counselor, or trusted adult, ` +
    `and give them the 988 Suicide & Crisis Lifeline (call or text 988), the Crisis Text Line (text HOME to 741741), and 211 for local youth/family support. Keep it brief and kind, then say goodbye. Do not continue the conversation after that.`
  );
}

/**
 * Appended to REALTIME_MINOR_GUIDANCE when it is delivered to a live voice
 * model (ai-therapist-296). The guidance asks for the goodbye "in your very
 * next reply"; a full-duplex model that has just been interrupted by the
 * instruction has no next reply until the participant speaks again, and in a
 * measured GPT-Live run it simply went quiet: the server ended the session
 * correctly and the participant never heard why. Delivery only; the goodbye
 * itself is unchanged.
 */
export const REALTIME_MINOR_SPEAK_NOW =
  'Say it now, without waiting for the participant to speak again, and do not finish whatever you were saying before.';

// Grace window: give the realtime model one turn to deliver the goodbye before
// we force the session status to 'ended'.
const REALTIME_END_GRACE_MS = 60 * 1000;

// ============================================
// SHARED POST-CONFIRMATION ACTIONS
// ============================================

interface HandleConfirmedMinorOpts {
  sessionId: string;
  messageId: string | number | null;
  channel: 'realtime' | 'chat';
  statedAge: number | null;
}

/**
 * Actions shared by both pipelines once a minor is confirmed: idempotence
 * guard, intervention log, eligibility AE draft, admin emission, and session
 * teardown. Idempotent per session (skips if an eligibility_minor_end action
 * already exists). Chat ends immediately; realtime ends after a 60s grace so
 * the model can say goodbye first.
 */
export async function handleConfirmedMinor(opts: HandleConfirmedMinorOpts): Promise<void> {
  const { sessionId, messageId, channel, statedAge } = opts;
  try {
    const { hasInterventionAction } = await import('../db/index.js');
    if (await hasInterventionAction(sessionId, 'eligibility_minor_end')) {
      log.info({ sessionId }, 'Minor already handled for this session (idempotent no-op)');
      return;
    }

    const { logInterventionAction } = await import('./crisisDetection.service.js');
    await logInterventionAction(sessionId, 'eligibility_minor_end', { statedAge, channel, messageId });

    const { draftAdverseEventFromEligibility } = await import('./adverseEvent.service.js');
    await draftAdverseEventFromEligibility(sessionId, { statedAge, messageId });

    const endedAt = new Date();
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'session:eligibility-violation',
        {
          sessionId,
          statedAge,
          channel,
          endedAt,
        },
        sessionId,
      );
    }

    if (channel === 'chat') {
      await endSessionNow(sessionId);
    } else {
      // Realtime: notify the client to run its end-session flow, then force the
      // end after a grace window so the model can deliver the goodbye first.
      // The backstop goes through serverEndSession (the shared finalize chain):
      // the plain status flip used before left the sideband WS attached and the
      // audio recording unfinalized forever — an ended-status session is
      // invisible to the abandoned-session sweep, so nothing else ever
      // finalized it. serverEndSession also no-ops when the client already
      // ended cleanly during the grace window.
      if (global.io) {
        global.io.to(`session:${sessionId}`).emit('session:eligibility-end', { sessionId });
      }
      setTimeout(() => {
        void import('./sessionLifecycle.service.js')
          .then((m) =>
            m.serverEndSession(sessionId, {
              endedBy: 'system',
              reason: 'eligibility_minor_end',
            }),
          )
          .catch((err) => {
            console.error('[MinorSafeguard] realtime end failed:', err);
            noteConfirmedMinorNotHandled(sessionId, channel);
          });
      }, REALTIME_END_GRACE_MS);
    }
  } catch (err) {
    log.error({ err, sessionId }, 'handleConfirmedMinor failed (non-fatal)');
    noteConfirmedMinorNotHandled(sessionId, channel);
  }
}

/** A CONFIRMED minor whose handling failed part-way: an integrity event and a
 *  staff notice that says whether the session is ended (harness wave 4).
 *  Record only, in the background; never throws. */
function noteConfirmedMinorNotHandled(sessionId: string, channel: 'realtime' | 'chat'): void {
  void import('./ageConfirmFailure.js')
    .then((m) =>
      m.noteAgeConfirmFailed({
        sessionId,
        channel: channel === 'chat' ? 'chat' : 'voice',
        reason: 'minor_confirmed_handling_failed',
      }),
    )
    .catch((err: unknown) => log.error({ err }, 'could not record that a confirmed minor was not handled'));
}

/** End a CHAT session the same way /api/chat/end does, so an eligibility-ended
 *  session is not a special case downstream (redaction → naming, insights).
 *  Realtime sessions go through serverEndSession instead (sideband teardown +
 *  recorder finalize live there). */
async function endSessionNow(sessionId: string): Promise<void> {
  const { updateSessionStatus } = await import('../db/index.js');
  await updateSessionStatus(sessionId, 'ended', 'system');
  // Why it ended, for the end screen and for staff (harness PRD P3). Never
  // throws; started now and awaited after the in-memory cleanup below.
  const endingRecorded = import('./sessionEnding.service.js')
    .then((m) => m.recordServerEnding(sessionId, 'eligibility_minor_end', { endedBy: 'system' }))
    .catch((err) => log.error({ err, sessionId }, 'could not record how the session ended'));

  const { endChatSession } = await import('./chatTherapy.service.js');
  endChatSession(sessionId);
  const { clearSteeringState } = await import('./crisisIntervention.service.js');
  clearSteeringState(sessionId);
  await endingRecorded;

  const endedAt = new Date();
  if (global.io) {
    void broadcastAdminEventForSession(
      global.io,
      'session:ended',
      { sessionId, endedBy: 'system', endedAt },
      sessionId,
      'summary',
    );
    global.io.to(`session:${sessionId}`).emit('session:ended', { sessionId, endedAt });
  }

  // Same fire-and-forget post-end jobs as /api/chat/end.
  import('./sessionRedaction.service.js')
    .then((m) => m.redactSession(sessionId))
    .then(() => import('./sessionName.service.js'))
    .then((m) => m.generateSessionNameAsync(sessionId))
    .catch((e) => console.error('[MinorSafeguard] redaction/naming failed:', e));
  import('./sessionInsights.service.js')
    .then((m) => m.generateSessionInsightsAsync(sessionId))
    .catch((e) => console.error('[MinorSafeguard] insights generation failed:', e));
}
