// What the high-risk response carried out in THIS process, per session: when
// its protocol steer last went out (or was held) and when its dashboard
// alert and monitoring change were last made. Asked by a pass that resumes a
// response seconds later (the crisis pipeline's prompt retry), for the case
// where the database could not record them either. Memory only.
const highRiskMade = new Map<string, { steerAt?: number; actsAt?: number }>();
const HIGH_RISK_MADE_MAX_SESSIONS = 500;

export function noteHighRiskMade(sessionId: string, what: 'steerAt' | 'actsAt'): void {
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
export function highRiskResponseMade(sessionId: string, sinceMs: number): { steer: boolean; acts: boolean } {
  const entry = highRiskMade.get(sessionId);
  return {
    steer: entry?.steerAt !== undefined && entry.steerAt >= sinceMs,
    acts: entry?.actsAt !== undefined && entry.actsAt >= sinceMs,
  };
}

/** Test hook. */
export function _resetHighRiskResponseMadeForTests(): void {
  highRiskMade.clear();
}
