// Which sessions this page saw the server's HIGH-risk crisis signal in
// (harness wave 4, package X4).
//
// The browser tells the server so when a session ends (`crisisActive` on the
// end request) and uses it for its own end screen, for the one case where the
// server could not read the session's risk (lib/sessionEnding.ts). That claim
// must be about THE SESSION BEING ENDED. A single flag on the page is not: a
// voice call that got the signal ends, the participant starts a fresh typed
// chat in the same tab, and the flag would still be up when that chat ends.
// So the knowledge is kept per session id, and a new session has it only when
// it is a continuation of the flagged one (the text hand-off after a cut, the
// recovery call, the return to voice), said explicitly with `carry`.
//
// Pure, no React, no I/O. Bounded: a page that runs many sessions keeps the
// newest MAX_SESSIONS.
const MAX_SESSIONS = 50;

type Id = string | null | undefined;

export interface CrisisSeenTracker {
  /** The server's high-risk signal arrived in this session. */
  mark(sessionId: Id): void;
  /** `to` continues the incident of `from`: it has seen the crisis if `from`
   *  had. Never clears anything, and does nothing for an unknown `from`. */
  carry(from: Id, to: Id): void;
  /** Did this page see the high-risk signal in this session (or in the one
   *  it continues)? False for no id and for any session never marked. */
  seenIn(sessionId: Id): boolean;
}

export function createCrisisSeenTracker(): CrisisSeenTracker {
  const seen = new Set<string>();
  const add = (id: string) => {
    seen.delete(id);
    seen.add(id);
    while (seen.size > MAX_SESSIONS) seen.delete(seen.values().next().value as string);
  };
  const valid = (id: Id): id is string => typeof id === 'string' && id !== '';
  return {
    mark(sessionId) {
      if (valid(sessionId)) add(sessionId);
    },
    carry(from, to) {
      if (valid(from) && valid(to) && seen.has(from)) add(to);
    },
    seenIn(sessionId) {
      return valid(sessionId) && seen.has(sessionId);
    },
  };
}
