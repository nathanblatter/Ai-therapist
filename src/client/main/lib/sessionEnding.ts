// How a session ended, as the browser handles it (harness PRD P3).
//
// Three jobs, all small and none of them React:
//
//  1. Remember WHY the session is ending. Each place that ends a session
//     (the End button, the time limit, a dead connection, the vendor closing
//     the call, the server saying it ended it) names its cause before it
//     starts the teardown. The first cause named for a session stands: a
//     teardown started by a lost connection must not be relabelled "the
//     participant ended it" by an End press that joins it.
//  2. Tell the server (the `cause` in the body of POST /end), and ask it what
//     the ending was (GET /api/sessions/:id/ending). The server decides where
//     it knows better: a vendor cut it recorded, a high-risk flag, whether an
//     on-call page was delivered, whether anything was saved.
//  3. When the server cannot be asked (offline is one way a session ends),
//     fall back to the browser's own cause, with every fact `unknown`: the
//     end screen then claims nothing about alerts or saving.
//
// Naming the cause and reporting the screen shown happen whether or not the
// `honest_endings` switch is on: they change nothing the participant sees,
// and with the switch off they are how "sessions that ended on a generic
// message" gets counted. Only the screens depend on the switch.
import {
  ENDING_FACTS_UNKNOWN,
  endingCategory,
  honestScreenFor,
  readSessionEndingView,
  reasonFromClientCause,
  type ClientEndCause,
  type EndCategory,
  type EndReason,
  type EndScreen,
  type EndingFacts,
  type SessionEndingView,
} from '../../../shared/sessionEnding';

/** Longest the end screen waits for the server's answer before using the
 *  browser's own cause. The session is already over; this only delays the
 *  screen that says so. */
export const ENDING_FETCH_TIMEOUT_MS = 2_500;

export interface EndCauseTracker {
  /** Name the cause of the ending in progress. Ignored if one is already named. */
  note: (cause: ClientEndCause) => void;
  /** The cause named, if any, without clearing it. */
  peek: () => ClientEndCause | null;
  /** The cause named, clearing it (the teardown that uses it). */
  take: () => ClientEndCause | null;
  /** Forget it: a new session is starting. */
  reset: () => void;
}

export function createEndCauseTracker(): EndCauseTracker {
  let cause: ClientEndCause | null = null;
  return {
    note: (next) => {
      if (cause === null) cause = next;
    },
    peek: () => cause,
    take: () => {
      const taken = cause;
      cause = null;
      return taken;
    },
    reset: () => {
      cause = null;
    },
  };
}

/** The cause for a GPT-Live `session.closed` the browser did not ask for. */
export function causeFromLiveClose(reason: unknown): ClientEndCause {
  if (reason === 'content') return 'vendor_cut_content';
  if (reason === 'expired') return 'vendor_cut_expired';
  return 'vendor_closed';
}

/**
 * The cause for a `session:status` "ended" notice from the server. The
 * server's own record holds the specific reason; the few the browser can name
 * usefully are named so the fallback screen is right when that record cannot
 * be fetched.
 */
export function causeFromServerStatus(data: { reason?: unknown } | null | undefined): ClientEndCause {
  const reason = data?.reason;
  if (reason === 'duration_limit') return 'duration_limit';
  if (reason === 'account_changed') return 'account_changed';
  if (reason === 'model_end_session') return 'model_ended';
  if (reason === 'eligibility_minor_end') return 'eligibility_end';
  return 'server_ended';
}

/**
 * The body of POST /end: the cause, beside whatever the route already takes.
 *
 * @param crisisActive the browser received the server's high-risk crisis
 *   signal in this session. Sent only when true (the body is otherwise what
 *   it always was). The server keeps it for the one case where it cannot read
 *   the session's risk itself: an ending whose risk is unreadable is then the
 *   safety path's, not a calm one.
 */
export function endRequestBody(
  cause: ClientEndCause | null,
  extra: Record<string, unknown> = {},
  crisisActive = false,
): string {
  const body = cause ? { ...extra, cause } : extra;
  return JSON.stringify(crisisActive ? { ...body, crisisActive: true } : body);
}

/** An ending, resolved for the end screen. */
export interface ResolvedEnding {
  category: EndCategory;
  reason: EndReason;
  facts: EndingFacts;
  /** Where the category came from: the server's record, or the browser (its
   *  own cause, or its own knowledge of a crisis the server could not read). */
  decidedBy: 'server' | 'browser';
}

/**
 * The ending to show.
 *
 * The server's classification is used whenever it has one. When it has no
 * record (migration not applied, write failed) its FACTS are still used with
 * the browser's cause; when it could not be reached at all, the browser's
 * cause is used with every fact unknown.
 *
 * @param crisisActive the browser saw the server's high-risk crisis signal in
 *   this session. Only consulted when the server could not say: it has no
 *   record of the ending, or its answer carries no safety path (`safetyPath`
 *   null: it could not read the session's risk). In the second case the
 *   server's category is the mechanical cause's, which may be a calm one, and
 *   a browser that saw the crisis puts the ending on the safety path. It
 *   never moves an ending OFF the safety path, and it changes nothing when
 *   the server did say (`safetyPath` true or false).
 */
export function resolveEnding(
  view: SessionEndingView | null,
  cause: ClientEndCause | null,
  crisisActive: boolean,
): ResolvedEnding {
  if (view && view.reason !== 'not_recorded' && view.reason !== 'unspecified') {
    if (view.safetyPath === null && crisisActive) {
      const category = endingCategory(view.reason, true);
      if (category !== view.category) {
        return { category, reason: view.reason, facts: view.facts, decidedBy: 'browser' };
      }
    }
    return { category: view.category, reason: view.reason, facts: view.facts, decidedBy: 'server' };
  }
  const reason = reasonFromClientCause(cause);
  const safetyPath = view?.safetyPath ?? crisisActive;
  return {
    category: endingCategory(reason, safetyPath),
    reason,
    facts: view?.facts ?? { ...ENDING_FACTS_UNKNOWN },
    decidedBy: 'browser',
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Ask the server how the session ended. Null on any failure or timeout. */
/**
 * The ending the end screen's header shows while the real one is being
 * fetched, and when it never arrives: nothing is known about the cause, so
 * only the browser's own knowledge of a crisis decides the frame. With a
 * crisis seen in this session that is the safety screen (crisis lines, and
 * nothing claimed about alerts or saving); without one, the plain "ended".
 */
export function placeholderEnding(crisisActive: boolean): ResolvedEnding {
  return resolveEnding(null, null, crisisActive);
}

export async function fetchSessionEnding(
  sessionId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = ENDING_FETCH_TIMEOUT_MS,
): Promise<SessionEndingView | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/ending`, {
      credentials: 'include',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return readSessionEndingView(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Which screen the participant ended on, for the record.
 *
 * @param honestEndings the `honest_endings` switch.
 */
export function screenShown(input: {
  honestEndings: boolean;
  ending: ResolvedEnding | null;
  signedOut: boolean;
}): EndScreen {
  if (input.signedOut) return 'signed_out';
  if (!input.honestEndings || !input.ending) return 'legacy';
  return honestScreenFor(input.ending.category);
}

/** Tell the server what was shown. Best effort: never throws, never awaited
 *  by anything the participant is waiting for. */
export async function reportEndScreen(
  sessionId: string | null,
  screen: EndScreen,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (!sessionId) return;
  try {
    await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/ending/screen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      keepalive: true,
      body: JSON.stringify({ screen }),
    });
  } catch {
    /* the record stays "not reported", which is what it is */
  }
}
