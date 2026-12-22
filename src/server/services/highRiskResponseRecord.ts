// What the high-risk response carried out in THIS process, per session: when
// its protocol steer last went out (or was held) and when its dashboard
// alert and monitoring change were last made. Asked by a pass that resumes a
// response seconds later (the crisis pipeline's prompt retry), for the case
// where the database could not record them either. Memory only.
// `steerAt`: the protocol steer was sent OR held for a socket (it was asked
// for, so it is not asked for again). `steerSentAt`: it was injected into the
// live model, which is the only one of the two that is delivery (audit row
// 16: a held steer is owed, not delivered). `cardAt`: its crisis card was
// accepted for the participant's browser (a refused emit is not noted).
const highRiskMade = new Map<string, { steerAt?: number; steerSentAt?: number; actsAt?: number; cardAt?: number }>();
const HIGH_RISK_MADE_MAX_SESSIONS = 500;

export function noteHighRiskMade(sessionId: string, what: 'steerAt' | 'steerSentAt' | 'actsAt' | 'cardAt'): void {
  const entry = highRiskMade.get(sessionId) ?? {};
  entry[what] = Date.now();
  highRiskMade.delete(sessionId);
  highRiskMade.set(sessionId, entry);
  if (highRiskMade.size > HIGH_RISK_MADE_MAX_SESSIONS) {
    for (const id of highRiskMade.keys()) {
      if (highRiskMade.size <= HIGH_RISK_MADE_MAX_SESSIONS / 2) break;
      highRiskMade.delete(id);
    }
  }
}

/** Did this process carry out the high-risk response's steer / its other
 *  actions for the session at or after `sinceMs`? */
export function highRiskResponseMade(
  sessionId: string,
  sinceMs: number,
): { steer: boolean; steerSent: boolean; acts: boolean; card: boolean } {
  const entry = highRiskMade.get(sessionId);
  return {
    steer: entry?.steerAt !== undefined && entry.steerAt >= sinceMs,
    steerSent: entry?.steerSentAt !== undefined && entry.steerSentAt >= sinceMs,
    acts: entry?.actsAt !== undefined && entry.actsAt >= sinceMs,
    card: entry?.cardAt !== undefined && entry.cardAt >= sinceMs,
  };
}

/** Test hook. */
export function _resetHighRiskResponseMadeForTests(): void {
  highRiskMade.clear();
}
