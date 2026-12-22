// What THIS PROCESS knows about a session's risk-ladder requirement, without
// a database read (harness PRD row 19). The end_session guard asks it when
// the ladder state cannot be read: a read failure refuses a model-initiated
// end only for a session this process has reason to believe was required to
// run the ladder (toolRegistry refuseCrisisEnd). A calm session, of which
// nothing is known here, is never refused on a read failure.
//
// "Reason to believe" is one of:
//   - this process put the requirement in front of the model and it was
//     confirmed (crisisIntervention maybeRequireRiskCheck: a confirmed
//     sideband injection, the chat guidance returned for the turn's own
//     request, or a late delivery of an owed requirement);
//   - an earlier read in this process found a delivered requirement and a
//     ladder that was not complete (riskLadderState readLadderState).
// A requirement that was NOT confirmed injected is never noted.
//
// Process-local on purpose: it is the fallback for when the database cannot
// be asked. Lost on a restart, in which case a read failure allows the end,
// as it did before the guard looked at the ladder at all.
const owed = new Map<string, number>();
const MAX_SESSIONS = 2000;

/** A ladder requirement reached the model in this session and is not known to be complete. */
export function noteLadderOwed(sessionId: string): void {
  owed.delete(sessionId);
  owed.set(sessionId, Date.now());
  if (owed.size > MAX_SESSIONS) {
    for (const id of owed.keys()) {
      if (owed.size <= MAX_SESSIONS / 2) break;
      owed.delete(id);
    }
  }
}

/** The ladder is complete on record, was never required, or the session is over. */
export function clearLadderOwed(sessionId: string): void {
  owed.delete(sessionId);
}

/** Does this process have reason to believe the session owes a ladder? */
export function ladderOwedHere(sessionId: string): boolean {
  return owed.has(sessionId);
}

/** Test hook. */
export function _resetLadderRequirementMemoryForTests(): void {
  owed.clear();
}
