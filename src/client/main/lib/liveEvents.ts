// What each event on a GPT-Live call's data channel means, moved out of
// App.tsx. App.tsx owns what they do to the page.
//
// Everything here is synchronous, and has to stay so: a vendor cut is one of
// these events, and the crisis screen goes up in the same tick it arrives,
// waiting for nothing (incident 2026-09-11).
import type { ChatMessage } from '../components/ChatLog';

/** Shape every GPT-Live data-channel event shares. Fields are read per case. */
export interface LiveServerEvent {
  type?: string;
  [key: string]: unknown;
}

/** A change to make to the message list. */
export type MessagesChange = (prev: ChatMessage[]) => ChatMessage[];

/** One tool call by the delegated backend. */
export interface LiveToolCall {
  callId: string;
  name: string;
  args: unknown;
}

export interface LiveApiError {
  code?: string;
  message?: string;
  client_event_id?: string;
}

export interface LiveHandlers {
  /** The session is ready. Nothing may be sent before this. */
  onStarted: (vendorSessionId: string | null) => void;
  /** Someone is speaking. `change` puts the words on screen; null when there were none. */
  onSpeech: (role: 'user' | 'assistant', change: MessagesChange | null) => void;
  /** Backend work started. Drives the "thinking" hint only: it is not a
   *  promise that the model will say anything about it. */
  onDelegation: () => void;
  onToolCall: (call: LiveToolCall) => void;
  /** The final event. Only this confirms finalization and final usage. */
  onClosed: (closed: { reason: unknown; usage: { seconds?: number } | undefined }) => void;
  /** Not necessarily terminal: moderation can cut off the assistant's current
   *  speech and leave the session running. */
  onApiError: (error: LiveApiError | undefined) => void;
  /** Every event but transcript deltas, which arrive several times a second. */
  onLifecycle: (event: LiveServerEvent) => void;
}

// Fragments from the same speaker within this distance of a row's interval join
// that row. It is an application choice, not a protocol value: a display group
// is not a semantic turn, and both speakers can be mid-row at the same time.
const CAPTION_GAP_MS = 2000;

/**
 * One caption row on screen.
 *
 * GPT-Live transcript deltas carry no item id and no turn-completed event, so
 * row identity is ours to invent and then keep stable — the captions guide is
 * explicit that deriving it from the (changing) text or from end timestamps
 * breaks as rows grow. `startMs`/`endMs` are positions on the session timeline,
 * not wall-clock times, and are used only for grouping.
 */
interface CaptionRow {
  id: string;
  startMs: number;
  endMs: number;
}

/**
 * Fold GPT-Live transcript fragments into caption rows. One per call: rows are
 * grouped by position on the SESSION timeline, which restarts at zero, so rows
 * carried over would let a recovery call's first words merge into the last row
 * of the call that was cut.
 *
 * The rules here come straight from the captions guide and each one is load
 * bearing:
 *  - the delta is concatenated EXACTLY as received (no trim, no inserted
 *    space) — the fragments already carry their own spacing;
 *  - a fragment is not a turn, and the model is full duplex, so the user and
 *    assistant rows are grown independently and can both be open at once;
 *  - rows keep the id they were created with and are never reordered, so a
 *    growing row does not jump to the bottom of an overlapping exchange;
 *  - the newest-first scan (rather than "always the last row") is what lets a
 *    late fragment land back in the earlier row it belongs to.
 */
export function createLiveCaptions(): (
  role: 'user' | 'assistant',
  delta: string,
  startMs: number,
  endMs: number,
) => MessagesChange | null {
  const all: Record<'user' | 'assistant', CaptionRow[]> = { user: [], assistant: [] };
  return (role, delta, startMs, endMs) => {
    if (!delta) return null;
    const rows = all[role];
    let row: CaptionRow | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const candidate = rows[i];
      if (startMs - candidate.endMs <= CAPTION_GAP_MS && candidate.startMs - endMs <= CAPTION_GAP_MS) {
        row = candidate;
        break;
      }
    }
    if (row) {
      const rowId = row.id;
      row.startMs = Math.min(row.startMs, startMs);
      row.endMs = Math.max(row.endMs, endMs);
      return (prev) => prev.map((m) => (m.id === rowId ? { ...m, text: m.text + delta } : m));
    }
    const id = crypto.randomUUID();
    rows.push({ id, startMs, endMs });
    return (prev) => [...prev, { id, role, text: delta }];
  };
}

/**
 * The tool call in one nested Responses event, or null.
 *
 * Only `response.output_item.done` matters to the browser: it is the one place
 * a call's name AND call_id both appear (an arguments-done event carries
 * neither).
 */
function readToolCall(inner: LiveServerEvent | undefined): LiveToolCall | null {
  if (inner?.type !== 'response.output_item.done') return null;
  const item = inner.item as { type?: string; name?: string; call_id?: string; arguments?: string } | undefined;
  if (item?.type !== 'function_call' || !item.name || !item.call_id) return null;
  let args: unknown = {};
  try {
    args = JSON.parse(item.arguments || '{}');
  } catch (err) {
    console.error(`[Live] Could not parse arguments for ${item.name}:`, err);
  }
  return { callId: item.call_id, name: item.name, args };
}

/** The data channel's message handler for one call. */
export function createLiveEventRouter(on: LiveHandlers): (data: string) => void {
  const caption = createLiveCaptions();
  const speech = (role: 'user' | 'assistant', event: LiveServerEvent) =>
    on.onSpeech(role, caption(role, String(event.delta ?? ''), Number(event.start_ms ?? 0), Number(event.end_ms ?? 0)));

  return (data) => {
    const event = JSON.parse(data) as LiveServerEvent;
    if (!event.type) return;
    switch (event.type) {
      case 'session.started':
        on.onStarted((event.session as { id?: string } | undefined)?.id ?? null);
        break;
      // There is no completion event and no item id for speech, so the rows are
      // grouped and owned entirely on our side.
      case 'session.input_transcript.delta':
        speech('user', event);
        break;
      case 'session.output_transcript.delta':
        speech('assistant', event);
        break;
      case 'session.delegation.created':
        on.onDelegation();
        break;
      // Nested Responses events arrive wrapped. The envelope's own type is
      // always 'response.event'; dispatching on it instead of the inner type
      // would silently drop every tool call.
      case 'response.event': {
        const call = readToolCall(event.event as LiveServerEvent | undefined);
        if (call) on.onToolCall(call);
        break;
      }
      case 'session.closed':
        on.onClosed({ reason: event.reason, usage: event.usage as { seconds?: number } | undefined });
        break;
      case 'error':
        on.onApiError(event.error as LiveApiError | undefined);
        break;
      default:
        break;
    }
    if (!event.type.endsWith('_transcript.delta')) on.onLifecycle(event);
  };
}
