// How the live monitor folds `sideband:transcript` events into the turns it
// shows (moved out of LiveMonitoring.tsx so it can be tested).
//
// With the researcher redaction gate on, a researcher who is not on
// safety-monitoring duty receives each event with its text removed and a
// `redaction_withheld` marker (src/shared/staffFeed.ts). The turn is still
// shown, with one line in place of the words. For a moment after duty starts
// or ends a socket can receive both copies of an event: the copy with the
// text wins, and a withheld copy never removes or repeats text already shown.
import { staffFeedWithheld, type StaffFeedWithheldReason } from '../../../shared/staffFeed';

export interface TranscriptTurn {
  itemId: string;
  role: 'assistant' | 'user';
  text: string;
  final: boolean;
  timestamp: string;
  /** The server found the microphone was muted for this whole turn (ai-therapist-412). */
  unverified?: boolean;
  /** Set while the turn's words have not been sent to this viewer, and why. */
  withheld?: StaffFeedWithheldReason;
}

export interface TranscriptEvent {
  sessionId: string;
  role: 'assistant' | 'user';
  itemId: string;
  delta?: string;
  text?: string;
  final: boolean;
  timestamp: string;
  redaction_withheld?: unknown;
}

/** The turns of one session after `data`, newest 200 kept. */
export function mergeTranscriptEvent(current: readonly TranscriptTurn[], data: TranscriptEvent): TranscriptTurn[] {
  const turns = [...current];
  const marker = staffFeedWithheld(data);
  const idx = turns.findIndex((t) => t.itemId === data.itemId);
  if (marker) {
    // No words in this copy: make sure the turn exists and note its end.
    if (idx === -1) {
      turns.push({
        itemId: data.itemId,
        role: data.role,
        text: '',
        final: data.final,
        timestamp: data.timestamp,
        withheld: marker.reason,
      });
    } else if (data.final && !turns[idx].final) {
      turns[idx] = { ...turns[idx], final: true };
    }
    return turns.slice(-200);
  }
  if (idx === -1) {
    turns.push({
      itemId: data.itemId,
      role: data.role,
      text: data.text ?? data.delta ?? '',
      final: data.final,
      timestamp: data.timestamp,
    });
  } else {
    const turn = turns[idx];
    // A final event carries the canonical full text; deltas append.
    if (data.final && data.text !== undefined) {
      turns[idx] = { ...turn, text: data.text, final: true, withheld: undefined };
    } else if (data.delta) {
      turns[idx] = { ...turn, text: turn.text + data.delta, withheld: undefined };
    }
  }
  return turns.slice(-200);
}
