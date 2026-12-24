// Adverse-event drafts that are still missing after they were tried again
// (server/services/adverseEventDraftSweep.service.ts, ai-therapist-513): the
// notice to the researchers of the organization, and the words of it and of
// its work-queue item. A count and a time only, nothing about a participant.
export const AE_DRAFTS_MISSING_EVENT = 'adverse-event:drafts-missing';

export interface AeDraftsMissingPayload {
  missing: number;
  at: string;
}

export function aeDraftsMissingTitle(missing: number): string {
  return `${missing} adverse event draft${missing === 1 ? '' : 's'} missing after a high-risk flag`;
}

/** The live notice, or null for a payload that is not one. */
export function aeDraftsMissingNotice(data: unknown): string | null {
  const missing = (data as Partial<AeDraftsMissingPayload> | null | undefined)?.missing;
  if (typeof missing !== 'number' || !Number.isInteger(missing) || missing < 1) return null;
  return `${aeDraftsMissingTitle(missing)}. See the Work Queue.`;
}
