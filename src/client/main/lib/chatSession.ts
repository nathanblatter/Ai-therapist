// The browser's requests for a typed-chat session (/api/chat/*), and what the
// server's answers mean, moved out of App.tsx.
//
// App.tsx owns the page: its state, the socket and its crisis cards, the end
// flow, and every line the participant reads except the server's own. An
// answer the page has something specific to show for is a value here; anything
// else is thrown, and the page shows its generic failure.
import {
  HANDOFF_START_TIMEOUT_MS,
  readHandoffStart,
  type HandoffFallback,
  type HandoffStartOutcome,
} from './crisisRecovery';
import type { HandoffReason } from '../../../shared/textHandoff';

function post(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/** The server's answer to a start request it did not fail on. Everything but `created` is a refusal. */
export type ChatStartAnswer =
  | { kind: 'created'; sessionId: string; opening: string | null }
  | { kind: 'session_limit'; body: unknown }
  | { kind: 'quiet_hours'; quietHours: { startHour: number; endHour: number } }
  | { kind: 'study_status'; status: 'paused' | 'withdrawn' | 'access_blocked' }
  /** The server's own words for a failure it can explain (the database did not answer in time). */
  | { kind: 'unavailable'; message: string }
  | { kind: 'already_active' };

/** Start an ordinary typed chat. */
export async function requestChatSession(body: { language: string; checkin: unknown }): Promise<ChatStartAnswer> {
  const response = await post('/api/chat/start', body);

  if (response.status === 429) {
    const refusal = await response.json().catch(() => null);
    console.warn('Rate limit exceeded:', refusal);
    return { kind: 'session_limit', body: refusal };
  }
  if (response.status === 403) {
    const refusal = await response.json().catch(() => null);
    if (refusal?.error === 'quiet_hours') return { kind: 'quiet_hours', quietHours: refusal.quietHours };
    if (refusal?.error === 'study_status') {
      return { kind: 'study_status', status: refusal.studyStatus === 'paused' ? 'paused' : 'withdrawn' };
    }
    if (refusal?.error === 'identifier_blocked') return { kind: 'study_status', status: 'access_blocked' };
    throw new Error(refusal?.message || 'Chat session start was forbidden (403)');
  }
  // Any other failure (a 500, or a 503 when the database did not answer in
  // time) is a failed start with a retry message, never a "session" with no id
  // (ai-therapist-366).
  if (!response.ok) {
    const refusal = await response.json().catch(() => null);
    if (response.status === 503 && typeof refusal?.message === 'string') {
      return { kind: 'unavailable', message: refusal.message };
    }
    throw new Error(`Chat session start failed (${response.status})`);
  }

  const data = await response.json();
  console.log('Chat session started:', data);
  if (data.alreadyActive) {
    console.warn('Active session already exists:', data.sessionId);
    return { kind: 'already_active' };
  }
  return {
    kind: 'created',
    sessionId: data.sessionId,
    opening: typeof data.opening === 'string' && data.opening ? data.opening : null,
  };
}

/**
 * Start the chat that continues a voice call the vendor ended. Bounded by
 * HANDOFF_START_TIMEOUT_MS, and never rejects: every failure is the `failed`
 * outcome, because the participant must be left on a screen with the crisis
 * lines whatever happened.
 */
export async function requestHandoffChat(
  language: string,
  cut: { voiceSessionId: string | null; reason: HandoffReason },
): Promise<HandoffStartOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HANDOFF_START_TIMEOUT_MS);
  try {
    const response = await post(
      '/api/chat/start',
      { language, continued_from: cut.voiceSessionId, handoff_reason: cut.reason },
      controller.signal,
    );
    return readHandoffStart(response.status, await response.json().catch(() => null), undefined, cut);
  } catch (error) {
    return readHandoffStart(0, null, error instanceof Error ? error.message : String(error), cut);
  } finally {
    clearTimeout(timer);
  }
}

/** Tell the server the browser worded a hand-off itself. True once the server has recorded it. */
export async function recordHandoffFallback(sessionId: string, fallback: HandoffFallback): Promise<boolean> {
  const response = await post('/api/chat/handoff-fallback', { sessionId, ...fallback });
  const body = (await response.json().catch(() => null)) as { recorded?: unknown } | null;
  return response.ok && body?.recorded === true;
}

/** Whether a new voice call may be started from this hand-off chat, asked fresh. */
export async function mayReturnToVoice(sessionId: string): Promise<boolean> {
  const response = await post('/api/chat/voice-return', { sessionId });
  return response.ok && ((await response.json()) as { allowed?: boolean }).allowed === true;
}

/** An overlay the server's tool calls ask the page to show (shared/toolOverlayPolicy.ts). */
export interface ChatToolEvent {
  name: string;
  args: unknown;
  /** A safety plan whose save did not confirm. */
  unconfirmed: boolean;
}

export type ChatMessageAnswer =
  | {
      kind: 'reply';
      text: string;
      toolEvents: ChatToolEvent[];
      /** The server ended the session (age eligibility, ai-therapist-106); `text` is its goodbye. */
      sessionEnded: boolean;
      /** Hand-off chats: whether a voice call may be offered now, or null when the server did not say. */
      voiceReturnAllowed: boolean | null;
      /** The server has recorded the browser-worded hand-off sent along. */
      fallbackRecorded: boolean;
    }
  /** The provider blocked this participant: a screen, not a line in the chat. */
  | { kind: 'access_blocked' }
  /** The server's own words for why there is no reply. */
  | { kind: 'notice'; text: string };

/** Send one typed message and read the reply. */
export async function sendChatMessage(
  sessionId: string | null,
  message: string,
  fallback: HandoffFallback | null,
): Promise<ChatMessageAnswer> {
  const response = await post('/api/chat/message', {
    sessionId,
    message,
    ...(fallback ? { handoff_fallback: fallback } : {}),
  });

  if (!response.ok) {
    const refusal = await response.json().catch(() => null);
    if (response.status === 403 && refusal?.error === 'identifier_blocked') return { kind: 'access_blocked' };
    // The session's context could not be rebuilt after a server restart
    // (ai-therapist-222): retrying will never work for this session.
    if (response.status === 409 && refusal?.error === 'session_unavailable') {
      return {
        kind: 'notice',
        text: refusal.message || 'This conversation is no longer available. Please start a new session.',
      };
    }
    // The database did not answer in time (ai-therapist-366): the server's
    // retry message, which also carries the crisis line.
    if (response.status === 503 && refusal?.error === 'database_unavailable' && typeof refusal.message === 'string') {
      return { kind: 'notice', text: refusal.message };
    }
    throw new Error('Failed to send message');
  }

  const data = await response.json();
  const toolEvents = (data.toolEvents ?? []) as Array<{ name: string; args?: unknown; unconfirmed?: boolean }>;
  return {
    kind: 'reply',
    text: data.response,
    // Ending the session is the server's to do, never a tool event's.
    toolEvents: toolEvents
      .filter((ev) => ev.name !== 'end_session' && ev.name !== 'stopSession')
      .map((ev) => ({ name: ev.name, args: ev.args ?? {}, unconfirmed: ev.unconfirmed === true })),
    sessionEnded: Boolean(data.sessionEnded),
    voiceReturnAllowed: typeof data.handoff?.voiceReturnAllowed === 'boolean' ? data.handoff.voiceReturnAllowed : null,
    fallbackRecorded: data.handoff?.recorded === true,
  };
}
