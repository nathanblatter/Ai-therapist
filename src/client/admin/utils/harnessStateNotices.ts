// Staff notices about harness state for a session (server event
// HARNESS_STATE_EVENT, shared/harnessStateNotice.ts): a voice call with no
// monitoring connection and what became of it, a safety steer that never
// reached the model, a required risk ladder left incomplete.
//
// Their own list, never the paging notice: one of these can arrive moments
// after a page decision for the same session and must not replace a "page
// NOT sent" or "NOT RECORDED" notice.
//
// One notice per session and topic, newest first, each dismissed on its own.
// A later notice on the same topic REPLACES the earlier one: "Correction" and
// "monitoring is back" take the place of the "unmonitored" notice they are
// about. A notice on another topic, or about another session, replaces
// nothing.
import { HARNESS_STATE_STATUSES, harnessStateLine, isHarnessStateStatus } from '../../../shared/harnessStateNotice';

export interface HarnessNotice {
  sessionId: string;
  /** The status code as sent (one this build does not know is still shown). */
  status: string;
  /** What the notice is about; notices replace each other within a topic. */
  topic: string;
  alarming: boolean;
  message: string;
  /** Why part of the event was withheld, when it was (set by the caller). */
  note?: string;
  at: string;
}

/** More than this many at once is not a list anyone reads; the oldest go. */
export const MAX_HARNESS_NOTICES = 12;

const CODE_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;

/** The notice's place in the list: its session and topic. */
export function harnessNoticeKey(notice: Pick<HarnessNotice, 'sessionId' | 'topic'>): string {
  return `${notice.sessionId}|${notice.topic}`;
}

/** A well-formed server notice, or null. A status this build does not know
 *  is shown as an alert on a topic of its own, so it replaces nothing. */
export function readHarnessNotice(data: unknown): HarnessNotice | null {
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d.sessionId !== 'string' || d.sessionId === '') return null;
  if (typeof d.status !== 'string' || !CODE_RE.test(d.status)) return null;
  const known = isHarnessStateStatus(d.status) ? HARNESS_STATE_STATUSES[d.status] : null;
  return {
    sessionId: d.sessionId,
    status: d.status,
    topic: known ? known.topic : `status:${d.status}`,
    alarming: known ? known.alarming : true,
    message: typeof d.message === 'string' && d.message.trim() !== '' ? d.message : harnessStateLine(d.status),
    at: typeof d.at === 'string' ? d.at : new Date().toISOString(),
  };
}

/** The list after a notice arrives: it takes the place of the notice for its
 *  own session and topic and goes to the top; every other notice stays. */
export function addHarnessNotice(list: readonly HarnessNotice[], notice: HarnessNotice): HarnessNotice[] {
  const key = harnessNoticeKey(notice);
  return [notice, ...list.filter((n) => harnessNoticeKey(n) !== key)].slice(0, MAX_HARNESS_NOTICES);
}

/** The list after staff dismiss one notice. */
export function dismissHarnessNotice(list: readonly HarnessNotice[], key: string): HarnessNotice[] {
  return list.filter((n) => harnessNoticeKey(n) !== key);
}

/** The list without any notice about this session (its alert was retracted). */
export function dismissHarnessNoticesForSession(list: readonly HarnessNotice[], sessionId: string): HarnessNotice[] {
  return list.filter((n) => n.sessionId !== sessionId);
}
