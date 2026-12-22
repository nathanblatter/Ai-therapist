// The browser's side of the participant-experience switches and the opening
// contract's acknowledgement (harness PRD P1-P3).
//
// Fail-safe: anything but a clean answer of `true` leaves a switch off, and
// off is the app exactly as it was. A failed fetch, a 500, an HTML error page
// and an older server all read as off.
import {
  PARTICIPANT_EXPERIENCE_OFF,
  readParticipantExperienceFlags,
  type ParticipantExperienceFlags,
} from '../../../shared/participantExperience';
import { OPENING_CONTRACT_VERSION } from '../../../shared/participantWording';
import { readVideoPrototypeHint } from '../../../shared/videoPrototype';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ParticipantExperienceAnswer {
  flags: ParticipantExperienceFlags;
  /**
   * Video input prototype (stage only, not part of the study;
   * shared/videoPrototype.ts): true only when the server's answer carried the
   * key, which it does only when every lock holds for this browser session.
   * The same request as before, read for one more key: no request is added.
   */
  videoPrototype: boolean;
}

/** The three switches and the video-prototype hint, from one request. */
export async function fetchParticipantExperience(fetchImpl: FetchLike = fetch): Promise<ParticipantExperienceAnswer> {
  try {
    const res = await fetchImpl('/api/config/participant-experience', { credentials: 'include' });
    if (!res.ok) return { flags: { ...PARTICIPANT_EXPERIENCE_OFF }, videoPrototype: false };
    const body: unknown = await res.json();
    return { flags: readParticipantExperienceFlags(body), videoPrototype: readVideoPrototypeHint(body) };
  } catch {
    return { flags: { ...PARTICIPANT_EXPERIENCE_OFF }, videoPrototype: false };
  }
}

export async function fetchParticipantExperienceFlags(
  fetchImpl: FetchLike = fetch,
): Promise<ParticipantExperienceFlags> {
  return (await fetchParticipantExperience(fetchImpl)).flags;
}

export interface OpeningContractStatus {
  enabled: boolean;
  version: string;
  acknowledged: boolean;
}

export const OPENING_CONTRACT_STATUS_OFF: OpeningContractStatus = Object.freeze({
  enabled: false,
  version: OPENING_CONTRACT_VERSION,
  acknowledged: false,
});

export function readOpeningContractStatus(body: unknown): OpeningContractStatus {
  if (typeof body !== 'object' || body === null) return { ...OPENING_CONTRACT_STATUS_OFF };
  const b = body as Record<string, unknown>;
  return {
    enabled: b.enabled === true,
    version: typeof b.version === 'string' ? b.version : OPENING_CONTRACT_VERSION,
    acknowledged: b.acknowledged === true,
  };
}

export async function fetchOpeningContractStatus(fetchImpl: FetchLike = fetch): Promise<OpeningContractStatus> {
  try {
    const res = await fetchImpl('/api/opening-contract/status', { credentials: 'include' });
    if (!res.ok) return { ...OPENING_CONTRACT_STATUS_OFF };
    return readOpeningContractStatus(await res.json());
  } catch {
    return { ...OPENING_CONTRACT_STATUS_OFF };
  }
}

/**
 * Must the contract be shown before this session starts?
 *
 * Only when the switch is on, the server says so too, and this participant
 * has not acknowledged the wording this page carries. A page whose wording is
 * not the server's current version (a tab left open across a release) does
 * not show its older text: the next page load shows the current one.
 */
export function openingContractDue(flagOn: boolean, status: OpeningContractStatus | null): boolean {
  if (!flagOn || !status || !status.enabled) return false;
  if (status.version !== OPENING_CONTRACT_VERSION) return false;
  return !status.acknowledged;
}

/** Whether the "How this works" link is offered (the contract can be re-read). */
export function openingContractAvailable(flagOn: boolean, status: OpeningContractStatus | null): boolean {
  return flagOn && status?.enabled === true;
}

/**
 * Record the acknowledgement. `recorded` is false when the server could not
 * be reached or could not store it; the participant is not held up either
 * way, and is asked again on a later visit, when it can be recorded.
 */
export async function acknowledgeOpeningContract(fetchImpl: FetchLike = fetch): Promise<{ recorded: boolean }> {
  try {
    const res = await fetchImpl('/api/opening-contract/acknowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ version: OPENING_CONTRACT_VERSION }),
    });
    if (!res.ok) return { recorded: false };
    const body = (await res.json().catch(() => null)) as { recorded?: unknown } | null;
    return { recorded: body?.recorded === true };
  } catch {
    return { recorded: false };
  }
}

/**
 * Everything the three switches add to, or take away from, the participant
 * app, as one value. App.tsx reads its switch-dependent decisions from here
 * and nowhere else, so "with a switch off the app is as it was" is one
 * comparison: `participantSurfaces(all off)` equals SURFACES_AS_BEFORE
 * (tested).
 */
export interface ParticipantSurfaces {
  /** P1: the contract is asked for before a session starts (when not yet acknowledged). */
  openingContractGate: boolean;
  /** P1: the "How this works" link is offered between sessions. */
  howThisWorksLink: boolean;
  /** P2: the perception indicator is mounted and its tracker runs. */
  perceptionIndicator: boolean;
  /** P3: the post-session screen is headed by how the session ended, and the
   *  server is asked what that was. */
  endingHeader: boolean;
  /** P3: a failed start is a notice above the Start button. */
  startFailedNotice: boolean;
  /** The toasts the end screens replace ("The connection to your session was
   *  lost...", "remotely ended by...", the failed-start toast). Shown while
   *  P3 is OFF. */
  legacyEndToasts: boolean;
  /** P3: the server's no-activity sweep ends the session on screen too. */
  endOnInactivitySweep: boolean;
}

export const SURFACES_AS_BEFORE: ParticipantSurfaces = Object.freeze({
  openingContractGate: false,
  howThisWorksLink: false,
  perceptionIndicator: false,
  endingHeader: false,
  startFailedNotice: false,
  legacyEndToasts: true,
  endOnInactivitySweep: false,
});

export function participantSurfaces(
  flags: ParticipantExperienceFlags,
  contractStatus: OpeningContractStatus | null,
): ParticipantSurfaces {
  return {
    openingContractGate: flags.openingContract === true,
    howThisWorksLink: openingContractAvailable(flags.openingContract === true, contractStatus),
    perceptionIndicator: flags.perceptionIndicator === true,
    endingHeader: flags.honestEndings === true,
    startFailedNotice: flags.honestEndings === true,
    legacyEndToasts: flags.honestEndings !== true,
    endOnInactivitySweep: flags.honestEndings === true,
  };
}
