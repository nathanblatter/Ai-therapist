// Sessions in which this process obtained a CONFIRMED under-18 verdict
// (services/minorSafeguard.service.ts confirmMinorDisclosure).
//
// The session is being ended, or is ended, for it. A later or parallel turn
// whose own age check could not finish must then not tell staff "the check
// could not be completed" over the more serious fact
// (services/ageConfirmFailure.ts). Process-local and bounded; ids only.
const MAX = 2000;
const confirmed = new Set<string>();

export function noteMinorConfirmed(sessionId: string): void {
  confirmed.delete(sessionId);
  confirmed.add(sessionId);
  if (confirmed.size > MAX) confirmed.delete(confirmed.values().next().value as string);
}

export function minorConfirmedHere(sessionId: string): boolean {
  return confirmed.has(sessionId);
}

/** Test hook. */
export function _resetConfirmedMinorsForTests(): void {
  confirmed.clear();
}
