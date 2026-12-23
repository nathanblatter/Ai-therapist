// The browser's side of one Grok Voice session (docs/grok-voice.md), moved out
// of App.tsx: the microphone, the start request, the proxy socket and what its
// messages mean.
//
// Instead of WebRTC to the vendor, the browser opens ONE WebSocket to our
// server, which proxies audio to xAI and owns everything else: transcripts,
// crisis scoring, tools, steering, usage. The browser sends microphone PCM and
// receives assistant PCM plus a small set of JSON notices
// (shared/grokVoiceProtocol.ts). It cannot steer the model: there is no
// client-side instructions channel to protect.
//
// App.tsx owns the page: its state, the end flow, and every line the
// participant reads except the two notices of a lost connection below.
import type { GrokServerMessage } from '../../../shared/grokVoiceProtocol';
import type { ChatMessage } from '../components/ChatLog';
import { GrokVoiceClient } from './grokVoiceClient';

type Notice<T extends GrokServerMessage['type']> = Extract<GrokServerMessage, { type: T }>;

/** Which voice backend to use: the admin's ai_model choice (a grok-voice-* id) and nothing else. */
export async function detectVoiceBackend(): Promise<'live' | 'grok'> {
  try {
    const res = await fetch('/api/config/ai-model', { credentials: 'include' });
    if (res.ok) {
      const data = (await res.json()) as { voice_backend?: string };
      if (data.voice_backend === 'grok') return 'grok';
    }
  } catch (err) {
    console.warn('[Voice] Could not read the voice backend; assuming GPT-Live:', err);
  }
  return 'live';
}

export interface GrokSessionCreated {
  kind: 'created';
  sessionId: string;
  wsPath: string;
  voice?: string;
  language?: string;
  sessionLimits: { max_duration_minutes?: number } | null;
}

/** The server's answer to a start request it did not fail on. Everything but `created` is a refusal. */
export type GrokStartAnswer =
  | GrokSessionCreated
  | { kind: 'session_limit'; body: unknown }
  | { kind: 'quiet_hours'; quietHours: { startHour: number; endHour: number } }
  | { kind: 'study_status'; status: 'paused' | 'withdrawn' }
  | { kind: 'unavailable'; message?: string }
  | { kind: 'already_active'; message?: string };

/** Reported as a session-request failure, not a WebRTC one (startSession). */
function requestError(message: string): Error {
  const err = new Error(message);
  err.name = 'SdpFetchError';
  return err;
}

/**
 * Ask our server for a session. It runs the study's gates and creates the
 * session; nothing about xAI comes back, just the id and the path of the proxy
 * socket. Throws when the request failed rather than being refused.
 */
export async function requestGrokSession(body: {
  voice: string;
  language: string;
  checkin: unknown;
}): Promise<GrokStartAnswer> {
  const response = await fetch('/api/grok/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (response.status === 429) return { kind: 'session_limit', body: await response.json().catch(() => null) };
  if (response.status === 403) {
    const refusal = await response.json().catch(() => null);
    if (refusal?.error === 'quiet_hours') return { kind: 'quiet_hours', quietHours: refusal.quietHours };
    if (refusal?.error === 'study_status') {
      return { kind: 'study_status', status: refusal.studyStatus === 'paused' ? 'paused' : 'withdrawn' };
    }
  }
  if (response.status === 409) {
    const refusal = await response.json().catch(() => null);
    console.warn('Grok backend not active/configured:', refusal);
    return { kind: 'unavailable', message: refusal?.message };
  }
  // The server's own words, crisis line included, as typed chat shows them.
  if (response.status === 503) {
    const refusal = await response.json().catch(() => null);
    if (refusal?.error === 'database_unavailable' && typeof refusal.message === 'string') {
      return { kind: 'unavailable', message: refusal.message };
    }
  }
  if (!response.ok) throw requestError(`Grok session request failed with status ${response.status}`);

  const data = await response.json();
  if (data.session?.exists) return { kind: 'already_active', message: data.message };
  if (!data.session_id || !data.ws_path) {
    throw requestError('Grok session response is missing session_id or ws_path');
  }
  return {
    kind: 'created',
    sessionId: data.session_id,
    wsPath: data.ws_path,
    voice: data.voice,
    language: data.language,
    sessionLimits: data.session_limits ?? null,
  };
}

/**
 * Caption rows keyed by role + upstream item id, so streamed assistant deltas
 * land on one row and the final transcript replaces it. Returns the change to
 * make to the message list, or null for an empty transcript.
 */
export function createCaptionRows(): (msg: Notice<'transcript'>) => ((prev: ChatMessage[]) => ChatMessage[]) | null {
  const rows = new Map<string, string>();
  return (msg) => {
    if (!msg.text) return null;
    const key = `${msg.role}:${msg.itemId}`;
    const existing = rows.get(key);
    if (existing) {
      // Participant text arrives cumulative (replace); assistant text streams
      // as deltas (append) until the final transcript replaces the row.
      const replace = msg.final || msg.role === 'user';
      return (prev) =>
        prev.map((m) => (m.id === existing ? { ...m, text: replace ? msg.text : m.text + msg.text } : m));
    }
    const id = crypto.randomUUID();
    rows.set(key, id);
    return (prev) => [...prev, { id, role: msg.role, text: msg.text }];
  };
}

/** Why the call is over, for the page's end flow. */
export interface GrokEnd {
  /** `server_ended`: the server closed the session itself (its record says why). Else the voice link failed. */
  cause: 'server_ended' | 'connection_lost';
  /** A lost connection only: the line for the participant and the client-event detail. */
  lost: { notice: string; detail: Record<string, unknown> } | null;
}

export interface GrokHandlers {
  onTranscript: (msg: Notice<'transcript'>) => void;
  /** UI-only notice of a tool the SERVER is executing. */
  onToolCall: (msg: Notice<'tool_call'>) => void;
  onToolOutcome: (msg: Notice<'tool_outcome'>) => void;
  /** Upstream reported an error. Not necessarily terminal. */
  onApiError: (msg: Notice<'error'>) => void;
  onSocketError: (message: string) => void;
  /**
   * Recoverable link state: the client retries its socket with backoff, or the
   * server is re-dialling xAI. A brief banner, no teardown.
   */
  onLink: (state: 'reconnecting' | 'restored') => void;
  /** The link is finished with: nothing is reconnecting any more. */
  onLinkGone: () => void;
  /** A teardown is already running: the call's end is then not news. */
  isTearingDown: () => boolean;
  /** Run the normal end flow. */
  onEnd: (end: GrokEnd) => void;
  /** Every notice but transcripts (several a second), for the events panel. */
  onNotice: (msg: GrokServerMessage) => void;
}

/** What each server notice means for the page. */
export function routeGrokMessage(msg: GrokServerMessage, on: GrokHandlers): void {
  switch (msg.type) {
    case 'transcript':
      on.onTranscript(msg);
      return;
    case 'tool_call':
      on.onToolCall(msg);
      break;
    case 'tool_outcome':
      on.onToolOutcome(msg);
      break;
    case 'error':
      on.onApiError(msg);
      break;
    case 'closed':
      // The server ended the session: participant end, time limit, model
      // end_session, admin, or an upstream loss.
      on.onLinkGone();
      if (!on.isTearingDown()) {
        on.onEnd(
          msg.reason === 'ended'
            ? { cause: 'server_ended', lost: null }
            : {
                cause: 'connection_lost',
                lost: {
                  notice:
                    'The connection to your session was lost. The session has ended — you can start a new one whenever you are ready.',
                  detail: { stage: 'grok_closed', reason: msg.reason },
                },
              },
        );
      }
      break;
    default:
      break;
  }
  on.onNotice(msg);
}

/** The socket is gone for good. `clean` when the server had said `closed` first, which has been handled. */
export function routeGrokClose(info: { code: number; reason: string; clean: boolean }, on: GrokHandlers): void {
  on.onLinkGone();
  if (info.clean || on.isTearingDown()) return;
  // Not recovered: the reconnect window ran out, or the server refused the
  // re-attach (4410: the session was already ended server-side).
  console.error(`[Grok] Voice socket dropped: ${info.code} ${info.reason}`);
  on.onEnd({
    cause: 'connection_lost',
    lost: {
      notice:
        'The connection to your session was lost. The session has ended. You can start a new one whenever you are ready.',
      detail: { stage: 'grok_socket_dropped', code: info.code },
    },
  });
}

export interface GrokCall {
  /** Open the microphone. First, so a denied permission never creates a session. */
  openMic: () => Promise<MediaStream>;
  /** Make the client for a created session. Its `connect()` opens the socket. */
  createClient: (wsPath: string, mic: MediaStream, on: GrokHandlers) => GrokVoiceClient;
  /** The current call's client, or null between calls. */
  client: () => GrokVoiceClient | null;
  /** Stop the client and the microphone. Safe when there is neither. */
  release: () => void;
}

/** One per page; it holds at most one call. */
export function createGrokCall(): GrokCall {
  let client: GrokVoiceClient | null = null;
  let mic: MediaStream | null = null;
  return {
    openMic: async () => {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      return mic;
    },
    createClient: (wsPath, stream, on) => {
      client = new GrokVoiceClient(wsPath, stream, {
        onMessage: (msg) => routeGrokMessage(msg, on),
        onLink: on.onLink,
        onClose: (info) => routeGrokClose(info, on),
        onError: on.onSocketError,
      });
      return client;
    },
    client: () => client,
    release: () => {
      client?.stop();
      client = null;
      mic?.getTracks().forEach((t) => t.stop());
      mic = null;
    },
  };
}
