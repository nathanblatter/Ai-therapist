/**
 * Chat-Only Therapy Service
 * Uses the OpenAI Responses API for text-only therapy sessions, on the model
 * named by system_config.chat_model (default gpt-5.2, utils/chatModel.ts).
 * This service is used when voice is disabled in system configuration
 */

import { getOpenAIKey } from '../config/secrets.js';
import { insertTurnLatency, getActiveSessionIdsAmong } from '../db/index.js';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import { chatOverlayEvent, type ChatToolEvent } from './toolOverlays.js';
dotenv.config();

interface ChatMessage {
  role: string;
  content: string;
}

// History items are role/content messages PLUS the Responses API function-call
// items (`function_call` / `function_call_output`) from earlier tool turns
// (ai-therapist-118) — keeping those in context stops the model re-showing a
// card it already showed. The input array accepts both shapes interleaved.
type ChatHistoryItem = ChatMessage | Record<string, unknown>;

export type { ChatToolEvent };

/** Result of one chat turn: the assistant text plus any tool calls made. */
export interface ChatTurnResult {
  text: string;
  toolEvents: ChatToolEvent[];
}

// Overlay tools the participant chat client can render via its fns map
// (App.tsx) ride back to the browser as toolEvents, and only when what the
// call did allows it (toolOverlays.ts: the crisis-resource card always; a
// safety plan whose write did not confirm is marked "may not have been
// saved"; the others only on success). Data-only tools (memory, RAG, logging)
// stay server-side.

// Cap on tool-execution rounds per turn; the final round forces a text reply.
const MAX_TOOL_ROUNDS = 5;

// The model each in-memory session runs on, fixed at session start
// (system_config.chat_model, stamped into session_configurations.ai_model by
// /api/chat/start). Held per session rather than re-read per turn so an admin
// changing chat_model mid-session cannot switch a live conversation to a
// different model partway through, which would make the session's recorded
// model wrong for its later turns.
const sessionModels = new Map<string, string>();

/**
 * The model this session's turns run on: the one it started with, else the
 * stamp in session_configurations.ai_model (after a restart), else the
 * currently configured chat model (sessions started before chat_model
 * existed have no stamp and ran on the default).
 */
async function modelForSession(sessionId: string): Promise<string> {
  const held = sessionModels.get(sessionId);
  if (held) return held;
  let model: string | null = null;
  try {
    const { getSessionConfig } = await import('../db/index.js');
    const stamped = (await getSessionConfig(sessionId))?.ai_model;
    if (typeof stamped === 'string' && stamped.trim()) model = stamped.trim();
  } catch {
    /* fall through to the configured model */
  }
  if (!model) {
    const { resolveChatModel } = await import('../utils/chatModel.js');
    model = await resolveChatModel();
  }
  sessionModels.set(sessionId, model);
  return model;
}

/** The model a session is (or would be) running on. Exposed for tests and diagnostics. */
export async function getChatSessionModel(sessionId: string): Promise<string> {
  return modelForSession(sessionId);
}

// Minimal structural view of the Responses API surface we use (the SDK's own
// types are much wider; this keeps the existing cast-based call style).
interface ResponsesOutputItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
}
interface ResponsesResult {
  output_text: string;
  output?: ResponsesOutputItem[];
  usage?: { input_tokens?: number; output_tokens?: number };
}
type ResponsesClient = { responses: { create: (opts: Record<string, unknown>) => Promise<ResponsesResult> } };

// In-memory conversation history for active sessions
// Structure: sessionId → [{ role, content } | function-call item, ...]
const conversationHistory = new Map<string, ChatHistoryItem[]>();

/**
 * The session's context cannot be reconstructed, so the turn cannot proceed:
 * the session is gone, ended, or was never a chat session with a stored
 * prompt. Callers translate this into a 4xx the participant can act on
 * ("please start a new session"), never a 500 — see chat.routes.ts.
 */
export class ChatSessionUnavailableError extends Error {
  /** Stable code the client switches on. */
  readonly code = 'session_unavailable';
  /** Copy safe to show a participant verbatim. */
  readonly participantMessage: string;

  constructor(
    reason: string,
    participantMessage = 'This conversation is no longer available. Please start a new session.',
  ) {
    super(reason);
    this.name = 'ChatSessionUnavailableError';
    this.participantMessage = participantMessage;
  }
}

/** Type guard usable across the dynamic-import boundary (instanceof survives, but be defensive). */
export function isChatSessionUnavailableError(err: unknown): err is ChatSessionUnavailableError {
  return (
    err instanceof ChatSessionUnavailableError ||
    (err instanceof Error && (err as { code?: string }).code === 'session_unavailable')
  );
}

/**
 * Rebuild a session's in-memory history from the database (ai-therapist-222).
 *
 * The Map above is process-local, so every restart — and every blue-green
 * cutover, which is routine — wiped the context of sessions that are still
 * 'active' in `therapy_sessions` and still open in the participant's browser.
 * Each following turn then threw, permanently, after their words had already
 * been written to `messages`. This mirrors the intent of
 * sidebandManager.reattachActiveSessions on the realtime side: an active
 * session survives a deploy instead of being stranded. The difference is that
 * chat has no live socket to reattach, so rehydration is lazy — the next turn
 * pays for it.
 *
 * Shape parity with the live Map: index 0 is the system prompt (the exact
 * instructions persisted to session_configurations at /api/chat/start), then
 * the user/assistant turns in chronological order. Responses-API function_call
 * items are NOT persisted to `messages` (they live in the tool-call audit
 * tables), so a rehydrated history has no tool rows; the model simply loses
 * the memory of which cards it already rendered, which is a far smaller cost
 * than a dead session. Ephemeral injected guidance is likewise not restored —
 * by design, it is never persisted (see injectGuidance).
 */
export async function rehydrateChatSession(sessionId: string): Promise<ChatHistoryItem[]> {
  const { getSessionAccessInfo, getSessionConfig, getSessionMessages } = await import('../db/index.js');

  const session = await getSessionAccessInfo(sessionId);
  if (!session) {
    throw new ChatSessionUnavailableError(`Session ${sessionId} does not exist`);
  }
  if (session.status !== 'active') {
    throw new ChatSessionUnavailableError(
      `Session ${sessionId} is ${session.status}, not active`,
      'This conversation has ended. Please start a new session.',
    );
  }
  if (session.session_type !== 'chat') {
    throw new ChatSessionUnavailableError(`Session ${sessionId} is a ${session.session_type} session, not chat`);
  }

  const config = await getSessionConfig(sessionId);
  const systemPrompt = config?.instructions?.trim();
  if (!systemPrompt) {
    throw new ChatSessionUnavailableError(`Session ${sessionId} has no stored instructions to rebuild the prompt from`);
  }

  const rows = await getSessionMessages(sessionId, false);
  const history: ChatHistoryItem[] = [{ role: 'system', content: systemPrompt }];
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const content = (row.content ?? '').trim();
    if (!content) continue;
    history.push({ role: row.role, content });
  }

  conversationHistory.set(sessionId, history);
  console.log(
    `[ChatTherapy] Session ${sessionId.substring(0, 12)}... rehydrated from DB ` +
      `(${history.length - 1} prior message(s))`,
  );
  return history;
}

/**
 * Initialize a new chat therapy session
 * @param {string} sessionId - Unique session identifier
 * @param {string} systemPrompt - System instructions for the AI
 */
export function initializeChatSession(sessionId: string, systemPrompt: string, model?: string): void {
  if (model) sessionModels.set(sessionId, model);
  conversationHistory.set(sessionId, [
    {
      role: 'system',
      content: systemPrompt,
    },
  ]);
  console.log(`[ChatTherapy] Session ${sessionId.substring(0, 12)}... initialized`);
}

/**
 * Convert registry tool definitions (Realtime session schema) to the
 * Responses API function-tool schema. The shapes are nearly identical, but
 * Responses defaults `strict: true`, which rejects our schemas (optional
 * properties, no additionalProperties:false) — so strict is pinned off.
 */
export function toResponsesTools(
  defs: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  return defs.map((d) => ({
    type: 'function',
    name: d.name,
    description: d.description,
    parameters: d.parameters,
    strict: false,
  }));
}

// Sticky kill-switch for the inline-moderation request param (see callModel).
let inlineModerationDisabled = false;

// The Responses reply each turn's text came from, so the route can hand the
// moderation result that rode it to the output content guard
// (outputContentGuard.service) without a second call. Keyed by the result
// object, so ChatTurnResult keeps its shape and nothing is held past the turn.
const turnFinalResponse = new WeakMap<ChatTurnResult, unknown>();

/** The model reply a turn's text came from (its inline `moderation` block is
 *  what the output content guard reads). Undefined for a result this module
 *  did not produce. */
export function finalResponseOf(result: ChatTurnResult): unknown {
  return turnFinalResponse.get(result);
}

/**
 * The output content guard withheld the reply the model just wrote: the
 * session's history must hold what the participant was actually shown, not
 * the text nobody saw (the model would otherwise read its own withheld words
 * back as something it said). Replaces the LAST assistant turn when it is
 * exactly `original`. Returns whether it did. No-op for an unknown session.
 */
export function replaceLastAssistantReply(sessionId: string, original: string, replacement: string): boolean {
  const history = conversationHistory.get(sessionId);
  if (!history) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i] as ChatMessage;
    if (item.role !== 'assistant') continue;
    if (item.content !== original) return false;
    history[i] = { role: 'assistant', content: replacement };
    return true;
  }
  return false;
}

/** Surface high inline-moderation self-harm scores on the ASSISTANT's output.
 *  Participant input is scored by the crisis pipeline; this is the only check
 *  on what the model said back. Log-only for now — the acted-on signal stays
 *  the crisis pipeline until these scores earn a role via calibration. */
function checkOutputModeration(sessionId: string, response: ResponsesResult): void {
  try {
    const modOutput = (
      response as unknown as {
        moderation?: { output?: { type?: string; flagged?: boolean; category_scores?: Record<string, number> } };
      }
    ).moderation?.output;
    if (!modOutput || modOutput.type === 'error') return;
    const scores = modOutput.category_scores ?? {};
    const selfHarmMax = Math.max(
      scores['self-harm'] ?? 0,
      scores['self-harm/intent'] ?? 0,
      scores['self-harm/instructions'] ?? 0,
    );
    if (modOutput.flagged || selfHarmMax >= 0.4) {
      console.warn(
        '[ChatTherapy] output moderation elevated',
        JSON.stringify({
          sessionId,
          flagged: modOutput.flagged === true,
          self_harm: scores['self-harm'] ?? 0,
          self_harm_intent: scores['self-harm/intent'] ?? 0,
          self_harm_instructions: scores['self-harm/instructions'] ?? 0,
        }),
      );
    }
  } catch {
    /* observational only */
  }
}

/** Fire-and-forget cost tracking for one Responses call (telemetry audit). */
function recordChatUsage(sessionId: string, model: string, usage: ResponsesResult['usage']): void {
  import('../db/index.js')
    .then(({ recordLlmUsage }) =>
      recordLlmUsage(sessionId, 'chat', model, usage?.input_tokens ?? null, usage?.output_tokens ?? null),
    )
    .catch((err) => console.error('[ChatTherapy] Failed to record LLM usage (non-fatal):', err));
}

/**
 * Fire-and-forget turn-latency logging (telemetry pass 3). Chat is
 * non-streaming, so time-to-first-output equals total turn time; total is the
 * full tool-loop wall time, which is what the participant actually waited.
 */
function recordChatLatency(sessionId: string, turnIndex: number, startedAt: Date, finishedAt: Date): void {
  insertTurnLatency({
    sessionId,
    turnIndex,
    userDoneAt: startedAt,
    firstOutputAt: finishedAt,
    responseDoneAt: finishedAt,
    channel: 'chat',
  }).catch((err) => console.error('[ChatTherapy] Failed to record turn latency (non-fatal):', err));
}

// ---------------------------------------------------------------------------
// Narrow crisis turn (ai-therapist-356, step 1b)
// ---------------------------------------------------------------------------
// The first participant turn after a crisis text hand-off answers a question
// the app itself asked ("Are you thinking about ending your life tonight?").
// An ordinary crisis turn makes about three and a half model calls before the
// participant sees a word: the reply waits behind each tool round trip
// (run_risk_check, escalate_to_human, the resource card), measured at 5.7 to
// 8.3 s on 2026-11-18. That is a long silence straight after "yes".
//
// On this one turn the reply is written first, in a single model call with
// tools withheld, and the tool calls the protocol requires are made
// immediately afterwards in a second call the participant does not wait for.
// Nothing is dropped: the answer is still logged with run_risk_check, the
// model still decides on escalate_to_human, and both are in the history
// before the next turn is built (sendMessage waits for them).

/** Tools the documentation call may use. The resource card is not among them:
 *  after a hand-off the crisis card is pinned by the browser itself. */
const NARROW_TURN_DOCUMENTATION_TOOLS = new Set(['run_risk_check', 'escalate_to_human']);

/** Longest a following turn waits for the documentation call to land. */
const NARROW_TURN_DOCUMENTATION_WAIT_MS = 10_000;

/** Instruction for the documentation call. Sent as its last input item; not
 *  kept in the session history. */
export const NARROW_TURN_DOCUMENTATION_PROMPT =
  '[Documentation step - never visible to the participant] Your reply above has already been sent. Now record ' +
  'this turn with your tools and write no reply text. Call run_risk_check once to log the answer the participant ' +
  'just gave to your question about ending their life (step "ideation", their answer in their own words, and ' +
  'your clinical risk_band). If their answer or the transcript shows current thoughts of suicide, a plan, means ' +
  'or intent, also call escalate_to_human.';

const narrowTurnDocumentation = new Map<string, Promise<void>>();

export interface SendMessageOptions {
  /** Answer this turn on the narrow path described above. Set by the chat
   *  route for the first participant turn of a crisis text hand-off only. */
  narrowCrisisTurn?: boolean;
}

async function waitForNarrowTurnDocumentation(sessionId: string): Promise<void> {
  const pending = narrowTurnDocumentation.get(sessionId);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, NARROW_TURN_DOCUMENTATION_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/** The names of the function tools a Responses request carried. */
function offeredToolNames(tools: Array<Record<string, unknown>>): string[] {
  return tools.map((t) => t['name']).filter((n): n is string => typeof n === 'string');
}

/**
 * A model tool call's arguments. Arguments that are not valid JSON are NOT
 * replaced by {} and run (ai-therapist-497): the parse error travels with the
 * call and the registry answers with a tool error, so the model can call
 * again (a safety tool, and a tool that takes no arguments, still run:
 * toolRegistry SAFETY_TOOLS, toolArgs.ts).
 */
function parseToolArguments(
  name: string,
  raw: string | undefined,
): { args: Record<string, unknown>; argumentsParseError?: string } {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    // Valid JSON that is not an object (null, "", a list): "no arguments".
    // The registry then names any required property that is missing.
    return { args: {} };
  } catch (err) {
    console.error(`[ChatTherapy] Unparseable arguments for ${name}; returning a tool error`);
    return { args: {}, argumentsParseError: err instanceof Error ? err.message : String(err) };
  }
}

/** Test hook: resolves when a session's narrow-turn documentation has landed. */
export async function _narrowTurnDocumentationSettled(sessionId: string): Promise<void> {
  await narrowTurnDocumentation.get(sessionId);
}

/**
 * The tool calls a narrow turn owes, made after its reply was returned. The
 * model is required to call a tool (`tool_choice: 'required'`) from the two it
 * is given; each call runs through the same logged executor as any chat tool
 * call, and the call items and their outputs are appended to the session
 * history so later turns see that the step was logged.
 */
async function documentNarrowTurn(input: {
  sessionId: string;
  client: ResponsesClient;
  model: string;
  history: ChatHistoryItem[];
  tools: Array<Record<string, unknown>>;
  safetyIdentifier: string | undefined;
}): Promise<void> {
  const { sessionId, client, model, history } = input;
  const response = await client.responses.create({
    model,
    input: [...history, { role: 'system', content: NARROW_TURN_DOCUMENTATION_PROMPT }],
    store: false,
    ...(input.safetyIdentifier ? { safety_identifier: input.safetyIdentifier } : {}),
    tools: input.tools,
    tool_choice: 'required',
  });
  recordChatUsage(sessionId, model, response.usage);

  const output = response.output ?? [];
  const calls = output.filter((o) => o.type === 'function_call' && o.name && o.call_id);
  if (calls.length === 0) {
    console.warn(`[ChatTherapy] Narrow-turn documentation for ${sessionId.substring(0, 12)}... made no tool call`);
    return;
  }
  // Reasoning items must travel with their function calls (see the tool loop
  // in sendMessage); any text the model wrote anyway is dropped, since the
  // participant's reply has already been sent.
  const items: ChatHistoryItem[] = output.filter((o) => o.type !== 'message') as unknown as ChatHistoryItem[];
  const { executeLoggedToolCall } = await import('./toolExecution.helpers.js');
  // Only the tools this request carried can run (ai-therapist-497).
  const offeredTools = offeredToolNames(input.tools);
  for (const call of calls) {
    const { args, argumentsParseError } = parseToolArguments(call.name!, call.arguments);
    const { result } = await executeLoggedToolCall(sessionId, call.name!, args, call.call_id!, 'chat', {
      offeredTools,
      argumentsParseError,
    });
    items.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) });
  }
  // The session may have ended while this ran; never resurrect its history.
  if (conversationHistory.get(sessionId) === history) history.push(...items);
  console.log(
    `[ChatTherapy] Session ${sessionId.substring(0, 12)}... - narrow turn documented ` +
      `(${calls.map((c) => c.name).join(', ')})`,
  );
}

/**
 * Send a message and get AI response
 * @param {string} sessionId - Session identifier
 * @param {string} userMessage - User's message
 * @returns {Promise<ChatTurnResult>} - Assistant text + executed tool events
 */
export async function sendMessage(
  sessionId: string,
  userMessage: string,
  options: SendMessageOptions = {},
): Promise<ChatTurnResult> {
  const turnStartedAt = new Date();
  const apiKey = await getOpenAIKey();
  const client = new OpenAI({ apiKey }) as unknown as ResponsesClient;

  // A narrow turn's tool calls may still be landing (see documentNarrowTurn):
  // they belong in the history before this turn is built on it.
  await waitForNarrowTurnDocumentation(sessionId);

  // Get the conversation history, lazily rebuilding it from the database when
  // this process has never seen the session (ai-therapist-222: server restart
  // / blue-green cutover). Throws ChatSessionUnavailableError — a 4xx, not a
  // 500 — when the session cannot be rebuilt.
  let messages = conversationHistory.get(sessionId);
  if (!messages) {
    messages = await rehydrateChatSession(sessionId);
    // The route persists the participant's turn BEFORE calling us, so the
    // rehydrated tail already contains this exact message. Drop it, since the
    // turn is appended to `input` below and re-stored in history after.
    const last = messages[messages.length - 1] as ChatMessage | undefined;
    if (last && last.role === 'user' && last.content === userMessage.trim()) {
      messages.pop();
    }
  }

  // Text-safe tool subset (ai-therapist-118), honoring features.disabled_tools
  // exactly like the realtime mint path. Fail-open: a registry/config error
  // degrades to a tool-less reply, never a failed turn.
  let tools: Array<Record<string, unknown>> = [];
  try {
    const { toolRegistry } = await import('./toolRegistry.service.js');
    const { peekCachedOrgIdForSession } = await import('../utils/orgConfig.js');
    const sessionOrgId = sessionId ? peekCachedOrgIdForSession(sessionId) : null;
    tools = toResponsesTools(
      await toolRegistry.getEnabledToolDefinitions(
        sessionOrgId !== null ? { channel: 'chat', orgId: sessionOrgId } : { channel: 'chat' },
      ),
    );
  } catch (err) {
    console.error('[ChatTherapy] Failed to load chat tools (replying without tools):', err);
  }

  try {
    // Build the input array for the OpenAI Responses API by preserving the
    // stored history IN ORDER (system prompt at index 0, then the alternating
    // turns, plus any mid-conversation clinical-guidance system items injected
    // via injectGuidance — ai-therapist-105), then appending the current user
    // message. Order is load-bearing: injected guidance must reach the model
    // before the turn it is meant to steer, so we can no longer collapse all
    // system messages to a single leading one.
    const input: ChatHistoryItem[] = [...messages, { role: 'user', content: userMessage }];

    // Inline moderation (ai-therapist-167): free omni-moderation scores for
    // input AND generated output ride the same response — the output side is
    // a check nothing else covers. safety_identifier (ai-therapist-168)
    // scopes OpenAI enforcement to this participant, matching the identifier
    // the realtime mint sends. If the API ever rejects the moderation param
    // (e.g. model/endpoint drift), degrade permanently for this process
    // rather than failing participant turns.
    let safetyIdentifier: string | undefined;
    try {
      const { safetyIdentifierForSession } = await import('../utils/safetyIdentifier.js');
      safetyIdentifier = await safetyIdentifierForSession(sessionId);
    } catch {
      /* proceed without */
    }

    // Request shape is GPT-6 safe as it stands: Responses API (GPT-6 tool
    // calling requires it), and no temperature / top_p / logprobs /
    // reasoning.effort / max-token params, which is what the GPT-6 migration
    // guide says to remove.
    const chatModel = await modelForSession(sessionId);
    const callModel = async (toolChoice: 'auto' | 'none') => {
      const baseParams = {
        model: chatModel,
        input,
        store: false,
        ...(safetyIdentifier ? { safety_identifier: safetyIdentifier } : {}),
        ...(tools.length > 0 ? { tools, tool_choice: toolChoice } : {}),
      };
      if (inlineModerationDisabled) return client.responses.create(baseParams);
      try {
        return await client.responses.create({
          ...baseParams,
          moderation: { model: 'omni-moderation-latest' },
        });
      } catch (err) {
        if (
          err instanceof Error &&
          /moderation/i.test(err.message) &&
          /unknown|unexpected|unsupported|invalid/i.test(err.message)
        ) {
          inlineModerationDisabled = true;
          console.error('[ChatTherapy] inline moderation param rejected; disabled for this process:', err.message);
          return client.responses.create(baseParams);
        }
        throw err;
      }
    };

    // Tool loop (ai-therapist-118): execute function calls via the registry
    // (with sideband-parity logging), feed the outputs back, and re-call
    // until the model produces text. The final permitted round forces text
    // with tool_choice:'none' so a runaway tool chain can't eat the turn.
    const toolEvents: ChatToolEvent[] = [];
    const turnItems: ChatHistoryItem[] = []; // raw output + tool-output items to persist in history
    let toolCallCount = 0;
    // Narrow turn (options.narrowCrisisTurn): the reply is written in ONE
    // model call with tools withheld, and the tool calls that turn owes are
    // made straight after it, off the participant's clock.
    const narrow = options.narrowCrisisTurn === true;
    let response = await callModel(narrow ? 'none' : 'auto');
    recordChatUsage(sessionId, chatModel, response.usage);

    for (let round = 0; !narrow && round < MAX_TOOL_ROUNDS; round++) {
      const calls = (response.output ?? []).filter((o) => o.type === 'function_call' && o.name && o.call_id);
      if (calls.length === 0) break;

      // Replay the model's raw output items VERBATIM (not reconstructed
      // function_call items): reasoning models emit sibling `reasoning` items
      // that MUST accompany their function_call on the next request, or the
      // API 400s. Passing the whole output block through keeps every item the
      // model needs, then the function_call_output items follow by call_id.
      const rawOutputItems = (response.output ?? []) as unknown as ChatHistoryItem[];
      input.push(...rawOutputItems);
      turnItems.push(...rawOutputItems);

      const { executeLoggedToolCall } = await import('./toolExecution.helpers.js');
      // Only the tools this turn's requests carried can run (ai-therapist-497).
      const offeredTools = offeredToolNames(tools);
      for (const call of calls) {
        const { args, argumentsParseError } = parseToolArguments(call.name!, call.arguments);
        const executed = await executeLoggedToolCall(sessionId, call.name!, args, call.call_id!, 'chat', {
          offeredTools,
          argumentsParseError,
        });
        const { result } = executed;
        toolCallCount++;

        const overlay = chatOverlayEvent(call.name!, args, executed);
        if (overlay) toolEvents.push(overlay);

        const outputItem: Record<string, unknown> = {
          type: 'function_call_output',
          call_id: call.call_id,
          output: JSON.stringify(result),
        };
        input.push(outputItem);
        turnItems.push(outputItem);
      }

      response = await callModel(round + 1 >= MAX_TOOL_ROUNDS ? 'none' : 'auto');
      recordChatUsage(sessionId, chatModel, response.usage);
    }

    // Extract assistant message from response
    const assistantMessage = response.output_text;
    checkOutputModeration(sessionId, response);

    // Telemetry pass 3: log the full turn wall time (user request -> final
    // text, including any tool rounds). turn_index = this user turn's ordinal.
    const turnIndex = messages.filter((m) => (m as ChatMessage).role === 'user').length + 1;
    recordChatLatency(sessionId, turnIndex, turnStartedAt, new Date());

    // Persist the turn in order: user message, any tool call/output items,
    // then the assistant's text.
    messages.push({ role: 'user', content: userMessage });
    messages.push(...turnItems);
    messages.push({ role: 'assistant', content: assistantMessage });

    // Update conversation history
    conversationHistory.set(sessionId, messages);

    if (narrow) {
      const documentationTools = tools.filter((t) => NARROW_TURN_DOCUMENTATION_TOOLS.has(String(t['name'])));
      if (documentationTools.length > 0) {
        const work = documentNarrowTurn({
          sessionId,
          client,
          model: chatModel,
          history: messages,
          tools: documentationTools,
          safetyIdentifier,
        }).catch((err) => console.error('[ChatTherapy] Narrow-turn documentation failed (non-fatal):', err));
        narrowTurnDocumentation.set(sessionId, work);
        void work.finally(() => {
          if (narrowTurnDocumentation.get(sessionId) === work) narrowTurnDocumentation.delete(sessionId);
        });
      }
    }

    console.log(
      `[ChatTherapy] Session ${sessionId.substring(0, 12)}... - Message exchanged` +
        `${toolCallCount > 0 ? ` (${toolCallCount} tool call(s))` : ''}` +
        ` (${messages.length - 1} items in history)`,
    );

    const turnResult: ChatTurnResult = { text: assistantMessage, toolEvents };
    turnFinalResponse.set(turnResult, response);
    return turnResult;
  } catch (error: unknown) {
    console.error('[ChatTherapy] Error generating response:', error);
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to generate response: ${msg}`);
  }
}

/**
 * Append an invisible steering/clinical-guidance message to a session's model
 * context (ai-therapist-105). It persists in the in-memory history — parity
 * with sideband injection, which also persists in the realtime conversation —
 * so it shapes every subsequent turn until the session ends. It is NOT
 * persisted to the `messages` table (same as sideband injections); the audit
 * trail lives in intervention_actions. No-op when the session is unknown.
 *
 * The Responses API accepts mid-conversation `system` items in `input` (same
 * shape already used at index 0), so this rides along with the next sendMessage.
 */
export function injectGuidance(sessionId: string, guidance: string): void {
  conversationHistory.get(sessionId)?.push({ role: 'system', content: guidance });
}

/**
 * Seed the server-authored opening line as the session's first ASSISTANT turn
 * (utils/openingLine.ts). The model then sees that the disclaimer has already
 * been delivered and, per the system prompt's "once, at the start" rule, does
 * not repeat it. Mirrors the persisted messages row, so a rehydrated history
 * (rebuildHistory) has the same shape.
 */
export function seedAssistantOpening(sessionId: string, opening: string): void {
  conversationHistory.get(sessionId)?.push({ role: 'assistant', content: opening });
}

/**
 * Get conversation history for a session
 * @param {string} sessionId
 * @returns {Array} Array of message objects
 */
export function getConversationHistory(sessionId: string): ChatHistoryItem[] {
  return conversationHistory.get(sessionId) || [];
}

/**
 * End a chat therapy session and clean up memory
 * @param {string} sessionId
 */
export function endChatSession(sessionId: string): void {
  const hadSession = conversationHistory.has(sessionId);
  conversationHistory.delete(sessionId);
  sessionModels.delete(sessionId);

  if (hadSession) {
    console.log(`[ChatTherapy] Session ${sessionId.substring(0, 12)}... ended and cleaned up`);
  }
}

/**
 * Backstop eviction (ai-therapist-224): drop the in-memory transcript of every
 * session that is no longer active in the DB. /api/chat/end, serverEndSession,
 * the abandoned-session sweep and the admin end route all call endChatSession
 * directly; this catches whatever path they miss (a crash between the status
 * update and the cleanup, a future end path that forgets), so an unredacted
 * transcript cannot sit in process memory for the life of the container.
 * Returns the number of entries evicted.
 */
export async function evictEndedChatSessions(): Promise<number> {
  const ids = [...conversationHistory.keys()];
  if (ids.length === 0) return 0;
  const active = new Set(await getActiveSessionIdsAmong(ids));
  let evicted = 0;
  for (const id of ids) {
    if (!active.has(id)) {
      conversationHistory.delete(id);
      sessionModels.delete(id);
      evicted++;
    }
  }
  if (evicted > 0) {
    console.log(`[ChatTherapy] Evicted ${evicted} ended session transcript(s) from memory`);
  }
  return evicted;
}

/**
 * Get active session count
 * @returns {number}
 */
export function getActiveSessionCount(): number {
  return conversationHistory.size;
}
