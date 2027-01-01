// Pure synchronous crisis-guidance copy adaptation for non-research orgs
// (e.g., welfare agencies). Kept in its own leaf module with zero DB or
// service dependencies so:
//   1. It adds 0ms latency on the hot crisis-steering path (never waits on DB).
//   2. It is never broken by unit tests that mock crisisIntervention.service.ts.
//
// Research orgs (or null/uncached orgs) return the input string byte-identically.

import { peekCachedOrgConfigForSession } from './orgConfig.js';

export interface CrisisCopyOrgShape {
  isResearchOrg: boolean;
  welfareProfile?: {
    agency_name?: string;
    crisis_contacts?: Array<{ name: string; phone?: string; text?: string }>;
  };
}

export function adaptCrisisGuidanceForOrg(guidance: string, orgCfg: CrisisCopyOrgShape | null | undefined): string {
  if (!orgCfg || orgCfg.isResearchOrg) return guidance;
  const agencyTeam = orgCfg.welfareProfile?.agency_name
    ? `${orgCfg.welfareProfile.agency_name}'s support team`
    : 'the agency support team';
  const localExtra = (orgCfg.welfareProfile?.crisis_contacts ?? [])
    .filter((c) => c.phone && c.phone !== '988' && c.phone !== '911')
    .slice(0, 2)
    .map((c) => `${c.name} (${c.phone})`)
    .join(', ');
  const replacementLine = localExtra
    ? `and ${localExtra} (plus 911 for immediate danger)`
    : 'and 911 for immediate danger';
  return guidance
    .replace(/\[Clinical guidance/g, '[Safety guidance')
    .replace(/and the BYU CAPS crisis line \(801-422-3035\)/g, replacementLine)
    .replace(/the research team's monitoring (dashboard|systems)/g, `${agencyTeam}'s safety monitoring $1`)
    .replace(/The research team's monitoring systems/g, `${agencyTeam}'s safety monitoring systems`)
    .replace(/reviewed by the research team/g, `reviewed by ${agencyTeam}`)
    .replace(/, or campus police or a resident assistant if they are on campus/g, '')
    .replace(/\(family, a roommate, an RA\)/g, '(family, a neighbor, a trusted friend, or emergency responders)');
}

/** Synchronous, zero-I/O adaptation for an active session using the in-memory
 *  session->org cache populated at session start. Fails open to input text. */
export function adaptCrisisGuidanceForSessionSync(sessionId: string, guidance: string): string {
  return adaptCrisisGuidanceForOrg(guidance, peekCachedOrgConfigForSession(sessionId));
}
