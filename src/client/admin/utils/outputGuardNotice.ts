// Staff notices for the output content guard (audit row 20,
// ai-therapist-490). The server sends `session:crisis-output-guard` when the
// guard, switched on, withheld an assistant reply, held back text the
// assistant wrote for the participant to keep, flagged what the assistant
// said on a call, or could not screen it. Until this file nothing in the
// admin app listened for it.
//
// A list, one notice per session (the newest outcome, with a count), each
// dismissed on its own: a second session's notice must not replace the first
// one's, and neither may take the paging notice's place. The shadow event
// (`session:output-guard-shadow`, switch off: nothing was changed) raises no
// notice; it is in the session's trace.
import { OUTPUT_GUARD_STAFF_EVENT } from '../../../shared/outputGuardEvents';

export const OUTPUT_GUARD_NOTICE_EVENT = OUTPUT_GUARD_STAFF_EVENT;

export type OutputGuardNoticeOutcome = 'withheld' | 'responded' | 'not_stored' | 'unscreened';

export interface OutputGuardNotice {
  sessionId: string;
  outcome: OutputGuardNoticeOutcome;
  channel: string;
  message: string;
  /** The server marked it repeated (several replies withheld in one session). */
  repeated: boolean;
  /** Guard events for this session since the notice was last dismissed. */
  count: number;
}

/** Most sessions shown at once; the oldest notices drop off the end. */
export const OUTPUT_GUARD_NOTICE_MAX = 10;

const FALLBACK: Record<OutputGuardNoticeOutcome, string> = {
  withheld: 'An assistant reply was not shown to the participant: the output content guard withheld it.',
  responded: 'The output content guard flagged what the assistant said on a voice call.',
  not_stored: 'Text the assistant wrote for the participant to keep was held back by the output content guard.',
  unscreened: 'The output content guard could not screen what the assistant said.',
};

const isOutcome = (v: unknown): v is OutputGuardNoticeOutcome =>
  v === 'withheld' || v === 'responded' || v === 'not_stored' || v === 'unscreened';

/** The notice for one broadcast, or null: no session, an outcome this screen
 *  does not know, or a shadow event (nothing happened to the participant). */
export function outputGuardNotice(data: unknown): OutputGuardNotice | null {
  const d = (data ?? {}) as Record<string, unknown>;
  const sessionId = typeof d.sessionId === 'string' ? d.sessionId : '';
  if (!sessionId || d.shadow === true || !isOutcome(d.outcome)) return null;
  return {
    sessionId,
    outcome: d.outcome,
    channel: typeof d.channel === 'string' ? d.channel : '',
    message: typeof d.message === 'string' && d.message.trim() !== '' ? d.message : FALLBACK[d.outcome],
    repeated: d.repeated === true,
    count: 1,
  };
}

/** The list with this notice in it: newest first, one per session. A session
 *  already listed keeps its place in the count and stays repeated once it is. */
export function addOutputGuardNotice(
  list: readonly OutputGuardNotice[],
  notice: OutputGuardNotice,
): OutputGuardNotice[] {
  const earlier = list.find((n) => n.sessionId === notice.sessionId);
  const merged: OutputGuardNotice = earlier
    ? { ...notice, count: earlier.count + 1, repeated: notice.repeated || earlier.repeated }
    : notice;
  return [merged, ...list.filter((n) => n.sessionId !== notice.sessionId)].slice(0, OUTPUT_GUARD_NOTICE_MAX);
}

/** The list without this session's notice. */
export function dismissOutputGuardNotice(list: readonly OutputGuardNotice[], sessionId: string): OutputGuardNotice[] {
  return list.filter((n) => n.sessionId !== sessionId);
}
