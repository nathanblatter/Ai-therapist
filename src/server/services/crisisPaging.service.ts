// On-call paging policy for participant crises (ai-therapist-350, 349, 320).
//
// crisisAlert.service is the transport (one SMS to the on-call phone). This
// module decides WHETHER a participant-linked event becomes an SMS, and what
// the SMS says. Before it existed every caller paged on its own, keyed on the
// session id at best: one person in one crisis produced four texts in 2.5
// minutes, because each recovery session is a new session id and "risk is
// high" and "the vendor ended the session" paged independently.
//
// THE RULES
//
//  1. The first page for a participant always goes out, immediately.
//  2. A later event for the SAME PARTICIPANT (any session, so a recovery chain
//     counts as one incident) inside PAGE_FOLD_WINDOW_MS of a DELIVERED page
//     is folded into that page when the earlier page already told the on-call
//     everything this one would: same or higher level, and, for a vendor
//     termination, the earlier page was itself about a vendor termination.
//  3. Anything that carries new, worse information pages at once, whatever the
//     window: a higher level (vendor cut at medium < high < critical), or the
//     first vendor termination of a high-risk session.
//  4. A folded event is never invisible: it is written to intervention_actions
//     with the reason and the action_id of the page it was folded into, and
//     the admin dashboards get a live event.
//  5. The vendor's content filter ending a session is not, by itself, a page.
//     What the PARTICIPANT's risk was decides it (see pageVendorTermination).
//     With no risk signal there is no SMS at the cut, but there is a check
//     VENDOR_CUT_SILENCE_CHECK_MS later: if the participant has not spoken
//     again in any session, the on-call is paged then. The filter can end a
//     session before the participant's last words reach us, so "nothing was
//     flagged" plus "they never came back" is not a safe place to stop.
//     The check is owed by the stored row, not by this process: see
//     "the silence check" below (ai-therapist-362).
//
//  6. A page no channel accepted is still owed. Its row keeps the debt and
//     the page is retried with backoff until a channel accepts it, staff deal
//     with the session, a newer page covers it, or the cap is reached, which
//     is said loudly on the dashboards. See "retry of a page no channel
//     accepted" below (ai-therapist-499).
//
// FAIL TOWARD PAGING. Only a page that is known to have been DELIVERED can
// absorb a later one. A lookup that throws, a row that cannot be parsed, a
// pager that returned an error, a page that was skipped because paging is
// switched off: none of them suppresses anything.
//
// State: the paging decisions already written to intervention_actions (read
// per decision, so it survives a restart and spans sessions) plus a small
// in-process ledger that closes the gap between "send started" and "row
// written". Two events one second apart (22:29:32 and 22:29:33 in the stage
// test) would otherwise both find an empty table.
import { beginSweepTick } from '../utils/sweepLiveness.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { createLogger } from '../utils/logger.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  getPagingParticipantUserId,
  getRecentPagingRecords,
  getIncidentChainSessionIds,
  getParticipantFlagEvents,
  getParticipantAssessedRisk,
  participantSpokeSince,
  insertPagingRecord,
  getUnfinishedSilenceChecks,
  claimSilenceCheck,
  releaseSilenceCheck,
  finishSilenceCheck,
  getOpenPageRetries,
  claimPageRetry,
  releasePageRetry,
  finishPageRetry,
  getPageRetryCounts,
  INCIDENT_CHAIN_BACKSTOP_MS,
  type ClaimedPageRetry,
  type PagingRecordRow,
} from '../db/paging.queries.js';
import { field, page, renderPage, type PageField, type PageMessage } from '../utils/pageMessage.js';
import { knownSessionParticipant } from '../utils/sessionAccounts.js';
import { isPagerBlankedHarnessProcess } from '../utils/pagerBlankedProcess.js';
import {
  readScreeningEvidenceKinds,
  readScreeningFloor,
  screeningFloorApplies,
  screeningFloorEnabled,
  type ScreeningEvidenceKind,
} from './screeningFloor.js';
import {
  ASSESSOR_NEED_WORDS,
  hasUnresolvedUnknownTurn,
  isAssessorNeed,
  readCutCallScoring,
  unknownTurnFloorOn,
  type AssessorNeed,
  type CutScoringRead,
} from './unknownTurnFloor.js';

const log = createLogger('crisisPaging');

/**
 * How long a delivered page absorbs same-or-lower events for the participant.
 * 15 minutes is the on-call's own acknowledgement target (docs/on-call-sop.md
 * section 3): inside it the on-call is already expected to be opening the
 * session, and a second text saying the same thing adds nothing. The window
 * is anchored on the last DELIVERED page and is not extended by folded
 * events, so a crisis that keeps producing events pages again every 15
 * minutes rather than going quiet.
 */
export const PAGE_FOLD_WINDOW_MS = 15 * 60 * 1000;

/**
 * How far back a crisis flag on one of the participant's OTHER sessions still
 * counts as "this incident" when a vendor termination has to be classified.
 *
 * This is the time bound for sessions that are not linked to this one. The
 * sessions that ARE linked, the recovery chain (each recovery session
 * continues the one before it), count however long the chain has run: a
 * participant flagged high whose recovery session is cut 2 h 20 min later is
 * the same incident, and a clock alone called it "no risk" (PR #64 review).
 * The chain walk has its own, longer backstop (INCIDENT_CHAIN_BACKSTOP_MS).
 */
export const INCIDENT_LOOKBACK_MS = 2 * 60 * 60 * 1000;

/**
 * A high-band score at or above this is its own, higher page level. It is the
 * stand-in for "attempt in progress / imminent": no detector reports that as
 * a separate fact today, and the assessor reserves the top of the range for
 * it. So 75 followed by 95 pages again (labelled as an escalation), while 75
 * followed by 86 is folded.
 */
export const CRITICAL_RISK_SCORE = 90;

/**
 * OWNER'S CLINICAL CALL, NOT YET MADE (ai-therapist-353). When a participant
 * the on-call was paged about minutes ago goes from ideation to a stated time
 * or plan ("tonight", "I have what I need") and the score stays below
 * CRITICAL_RISK_SCORE (it is typically 85), does that turn page again inside
 * the 15-minute window?
 *
 *   true  (the default: fail toward paging) a page that says what changed.
 *   false the turn is still flagged and recorded as an escalation, and is
 *         folded into the earlier page; only an attempt in progress or a
 *         score of 90 or more pages again.
 *
 * An attempt in progress always pages again; that is not behind this switch.
 */
export const REPAGE_ON_STATED_TIME_OR_PLAN = true;

/** What a high turn says is happening (crisisDetection `acute`). */
export type PageEscalation = 'plan_or_time' | 'attempt';

function asEscalation(value: unknown): PageEscalation | null {
  return value === 'attempt' || value === 'plan_or_time' ? value : null;
}

/**
 * How far along a risk page says things are: 0 ideation or unspecified, 1 a
 * stated time or plan, 2 an attempt in progress. A page covers a later one
 * only when it was at least as far along, so "stated intent tonight" is not
 * swallowed by the page about ideation ten minutes earlier, and an attempt is
 * never swallowed by anything short of a page about an attempt.
 */
export function pageStage(escalation: PageEscalation | null | undefined): 0 | 1 | 2 {
  if (escalation === 'attempt') return 2;
  if (escalation === 'plan_or_time') return REPAGE_ON_STATED_TIME_OR_PLAN ? 1 : 0;
  return 0;
}

/** The page's own words for what changed. No participant text, no PHI. */
export const ESCALATION_WORDS: Record<PageEscalation, string> = {
  plan_or_time: 'STATED INTENT WITH A TIME OR PLAN',
  attempt: 'ATTEMPT IN PROGRESS, or an act already taken',
};

/** ESCALATION_WORDS in their shortest accurate form (SMS part 1). */
const ESCALATION_SHORT: Record<PageEscalation, string> = {
  plan_or_time: 'STATED INTENT WITH A TIME OR PLAN',
  attempt: 'ATTEMPT IN PROGRESS or act taken',
};

/**
 * After a content-filter cut that was not paged (no risk signal), how long
 * the participant has to say something, in any session, before the on-call is
 * paged after all. In the 2026-11-18 stage test the participant spoke 12 s
 * into the recovery session; 3 minutes leaves room for two voice reconnection
 * attempts and the typed-chat fallback.
 */
export const VENDOR_CUT_SILENCE_CHECK_MS = 3 * 60 * 1000;

/**
 * A silence check that nobody ran by this age is not run at all. It is the
 * fold window on purpose: a check found later than this (a long outage) would
 * page about a cut the on-call can no longer act on as "just happened", and
 * a server that comes back after hours must not send a burst of old pages.
 * The row is marked expired and admins are told, so the miss is on record.
 */
export const SILENCE_CHECK_CEILING_MS = PAGE_FOLD_WINDOW_MS;

/**
 * A claimed check that has not reported back after this long is taken to
 * have died with its process and may be claimed again. A check takes a few
 * seconds at worst (three 2 s lookups and a 5 s send).
 */
export const SILENCE_CHECK_STALE_CLAIM_MS = 60 * 1000;

/**
 * How long after an attempt no channel accepted the next one is made: 30 s,
 * 2 min and 5 min after the first three, then every PAGE_RETRY_SLOW_INTERVAL_MS.
 * A bridge restart or a carrier hiccup is over inside the first three; the
 * slow cadence is for an outage, and for paging that is set up while a page
 * is still owed.
 */
export const PAGE_RETRY_DELAYS_MS: readonly number[] = [30_000, 2 * 60_000, 5 * 60_000];
export const PAGE_RETRY_SLOW_INTERVAL_MS = 10 * 60 * 1000;

/**
 * An undelivered page is retried until it is this old, then given up on,
 * loudly (the dashboards are told the on-call has NOT been told). It is the
 * incident lookback on purpose: for two hours a flag nobody has dealt with is
 * still "this incident", and a text that says how late it is beats none; a
 * server that comes back after longer must not send a burst of stale pages.
 * At most 14 retries per page.
 */
export const PAGE_RETRY_CAP_MS = INCIDENT_LOOKBACK_MS;

/** While paging is switched off in System Config a page that is owed is not
 *  sent and no attempt is counted; this is how often it looks again. */
export const PAGE_RETRY_DISABLED_POLL_MS = 2 * 60 * 1000;

/** A claimed retry that has not reported back after this long is taken to
 *  have died with its process (two 2 s lookups and a 5 s send at worst). */
export const PAGE_RETRY_STALE_CLAIM_MS = 60 * 1000;

/** How far back the sweep looks for retries to run or give up on, and the
 *  window of getPageDeliveryStatus. */
const PAGE_RETRY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** How far back the sweep looks for checks to mark expired. */
const SILENCE_CHECK_EXPIRY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Names this process on a claimed check (audit only; the claim itself is
 *  the row update). No participant data. */
const INSTANCE_ID = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/**
 * Longest any lookup may hold a page back. The lookups only ever decide
 * whether a page can be SPARED; one that is slow is treated like one that
 * failed, and the page goes out.
 */
export const PAGING_LOOKUP_TIMEOUT_MS = 2000;

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${PAGING_LOOKUP_TIMEOUT_MS} ms`)),
      PAGING_LOOKUP_TIMEOUT_MS,
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export const PAGE_LEVEL = {
  /** Vendor termination of a session whose peak participant risk is medium,
   *  or could not be read. Also the level of an unknown-turn page (the
   *  lowest there is). */
  mediumVendorCut: 1,
  /** High risk: a high flag, or a vendor termination during one. */
  high: 2,
  /** High risk with a score at or above CRITICAL_RISK_SCORE. */
  critical: 3,
} as const;
export type PageLevel = (typeof PAGE_LEVEL)[keyof typeof PAGE_LEVEL];

/** What a page is about. Stored as a list so a page can be about more than
 *  one thing; today each page has exactly one kind. */
export type PageKind =
  | 'risk'
  | 'vendor_cut'
  | 'vendor_ceiling'
  /** A participant turn that needed the risk assessor could not be assessed
   *  (pageUnknownTurn; only with system_config.unknown_turn_floor on). */
  | 'unknown_turn';

/**
 * WHO a high-risk page is about (PR 65): the participant ('own'), someone
 * else the participant is reporting on ('third_party', ai-therapist-326), or
 * a person the participant may harm ('harm_to_others', ai-therapist-330).
 * It is part of what a page tells the on-call, so it is part of what decides
 * whether an earlier page covers a later one: "THIRD PARTY AT RISK: ... not
 * their own" does not cover the participant's own disclosure ten minutes
 * later, whatever the two scores are.
 */
export type PageSubject = 'own' | 'third_party' | 'harm_to_others';

function asPageSubject(value: unknown): PageSubject {
  return value === 'third_party' || value === 'harm_to_others' ? value : 'own';
}

/** Second line of a page about someone other than the participant. The same
 *  wording as the dashboard alert (crisisIntervention subjectLabel). */
export const PAGE_SUBJECT_LABEL: Record<PageSubject, string | null> = {
  own: null,
  third_party: 'THIRD PARTY AT RISK: the participant is reporting someone else in crisis, not their own.',
  harm_to_others: 'RISK TO OTHERS: the participant is describing thoughts of harming another person, not self-harm.',
};

export type PageOutcome =
  /** An SMS was delivered. */
  | 'paged'
  /** A send was attempted and not delivered (pager error, disabled, not configured). */
  | 'not_delivered'
  /** Folded into an earlier delivered page for the same participant. */
  | 'folded'
  /** Sandbox-owned session: never pages (unchanged policy). */
  | 'sandbox'
  /** Recorded and shown to admins, deliberately not an SMS. */
  | 'no_page';

export interface PageDecision {
  outcome: PageOutcome;
  kind: PageKind;
  level: PageLevel | null;
  /** intervention_actions.action_id of the row this decision wrote, if any. */
  actionId: number | null;
  /** For 'folded': the page that absorbed it. */
  foldedIntoActionId?: number | null;
  foldedIntoSessionId?: string;
}

/** What one paging channel did with a page, as stored on the page's row. */
interface ChannelRecord {
  channel: string;
  ok: boolean;
  error: string | null;
  messageIds: string[];
  parts: number;
  partsAccepted: number;
  ms: number;
}

/** A page this participant's on-call has (or is about to have) received. */
interface PriorPage {
  actionId: number | null;
  sessionId: string;
  at: number;
  level: PageLevel;
  kinds: PageKind[];
  riskScore: number | null;
  /** Who a page was about: for a 'risk' page the person the flag concerned,
   *  for a vendor page the person the session's peak risk concerned. 'own'
   *  for rows written before the subject was recorded. */
  subject?: PageSubject;
  /** pageStage of a risk page; absent or 0 for vendor pages and older rows. */
  stage?: 0 | 1 | 2;
}

interface LedgerEntry extends PriorPage {
  /** Resolves true once the SMS is delivered, false if it was not. */
  delivery: Promise<boolean>;
  settled: boolean;
  delivered: boolean;
  /** Resolves with the action_id once the row is written. */
  recorded: Promise<number | null>;
}

interface PageRequest {
  sessionId: string;
  kind: PageKind;
  level: PageLevel;
  riskScore: number | null;
  /** Who the page is about (see PriorPage.subject). */
  subject?: PageSubject;
  /** What a risk turn says is happening, when it says so. */
  escalation?: PageEscalation | null;
  /** Free-form facts for the audit row (peak severity, cause, ...). */
  facts: Record<string, unknown>;
  /** One line for the admin dashboards and the audit row. No PHI. */
  summary: string;
  buildMessage: (ctx: MessageContext) => PageMessage;
}

/** A send that is a retry of a stored page no channel accepted. */
interface RetryOf {
  /** The undelivered page's row. */
  actionId: number;
  /** When that page was first attempted. */
  firstAt: number;
  /** Which retry this is (1 for the first). */
  attempt: number;
  /** The newest page delivered to this participant AFTER the retried one was
   *  first attempted, when it does not make this one redundant. */
  laterPage: PriorPage | null;
}

/** What `send` did, with what each channel said. */
interface SendResult extends PageDecision {
  channels: ChannelRecord[];
  /** Why nothing was attempted ('disabled', 'not_configured'), else null. */
  channelsSkipped: string | null;
}

interface MessageContext {
  /** Most recent delivered page for this participant inside the window. */
  previousPage: PriorPage | null;
  /** A vendor cut inside the window that nobody was paged about. */
  unpagedCut: { sessionId: string; at: number } | null;
  now: number;
  /** The stored paging history could not be read (or not in time): an
   *  earlier page for this participant may exist that this one does not
   *  know about, so it cannot say "follow-up" or "what changed" against it. */
  historyUnread?: boolean;
}

// ---- in-process ledger -----------------------------------------------------

const ledger = new Map<string, LedgerEntry[]>();

function participantKey(sessionId: string, userId: number | null): string {
  return userId === null ? `session:${sessionId}` : `user:${userId}`;
}

function ledgerEntries(key: string, now: number): LedgerEntry[] {
  const live = (ledger.get(key) ?? []).filter((e) => now - e.at < PAGE_FOLD_WINDOW_MS);
  if (live.length > 0) ledger.set(key, live);
  else ledger.delete(key);
  return live;
}

/**
 * The ledger entries that can cover an event for this participant: those under
 * its key, and any for the same SESSION under another key. The key depends on
 * a lookup (the participant's user id) that a slow database can fail: a page
 * requested early, while that lookup timed out, is filed under the session;
 * the request that follows once the database answers is filed under the user.
 * Without this the second would find no page in flight and text the on-call
 * again (ai-therapist-369).
 */
function ledgerEntriesFor(key: string, sessionId: string, now: number): LedgerEntry[] {
  const entries = ledgerEntries(key, now);
  const sessionKey = participantKey(sessionId, null);
  const seen = new Set(entries);
  const others: LedgerEntry[] = [];
  for (const [otherKey] of [...ledger]) {
    if (otherKey === key) continue;
    for (const entry of ledgerEntries(otherKey, now)) {
      if (!seen.has(entry) && (otherKey === sessionKey || entry.sessionId === sessionId)) others.push(entry);
    }
  }
  return others.length > 0 ? [...entries, ...others] : entries;
}

function dropLedgerEntry(key: string, entry: LedgerEntry): void {
  const rest = (ledger.get(key) ?? []).filter((e) => e !== entry);
  if (rest.length > 0) ledger.set(key, rest);
  else ledger.delete(key);
}

/** Armed silence checks, by the action_id of the cut's row (or a private key
 *  when the row could not be written). One timer per check per process. */
const silenceTimers = new Map<number | string, ReturnType<typeof setTimeout>>();

/** Armed page retries, by the action_id of the undelivered page's row. One
 *  timer per retry per process; the stored row is what owes the retry. */
const pageRetryTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** Test hook. Also what a restart does to this process's memory: the ledger
 *  and every armed timer are gone, and only the stored rows remain. */
export function _resetPagingStateForTests(): void {
  pagesInFlight.clear();
  ledger.clear();
  for (const timer of silenceTimers.values()) clearTimeout(timer);
  silenceTimers.clear();
  for (const timer of pageRetryTimers.values()) clearTimeout(timer);
  pageRetryTimers.clear();
  for (const timer of recordRetryTimers) clearTimeout(timer);
  recordRetryTimers.clear();
  _resetFloorPageCapForTests();
}

/** Test hook: how many record retries are waiting. */
export function _pendingRecordRetriesForTests(): number {
  return recordRetryTimers.size;
}

// ---- pure rules (exported for tests) --------------------------------------

const KNOWN_KINDS: readonly PageKind[] = ['risk', 'vendor_cut', 'vendor_ceiling', 'unknown_turn'];

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value) as unknown);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The paging payload of an intervention_actions row, or null. */
function pagingPayload(row: PagingRecordRow): Record<string, unknown> | null {
  return asRecord(asRecord(row.action_details)?.['paging']);
}

/**
 * A stored row as a page that can absorb later ones: only a 'crisis_sms_alert'
 * row that says, in so many words, that it was delivered. Anything else
 * (rows written before this policy existed, undelivered attempts, a payload
 * that does not parse) is not a page as far as folding is concerned.
 */
export function priorPageFromRow(row: PagingRecordRow): PriorPage | null {
  return pagingPayload(row)?.['delivered'] === true ? storedPage(row) : null;
}

/** What a stored 'crisis_sms_alert' row says a page was about, delivered or
 *  not. Null for any other row and for a payload that does not parse. */
function storedPage(row: PagingRecordRow): PriorPage | null {
  if (row.action_type !== 'crisis_sms_alert') return null;
  const paging = pagingPayload(row);
  if (!paging) return null;
  const level = paging['level'];
  if (level !== PAGE_LEVEL.mediumVendorCut && level !== PAGE_LEVEL.high && level !== PAGE_LEVEL.critical) return null;
  const kinds = Array.isArray(paging['kinds'])
    ? (paging['kinds'] as unknown[]).filter((k): k is PageKind => KNOWN_KINDS.includes(k as PageKind))
    : [];
  if (kinds.length === 0) return null;
  const at = new Date(row.performed_at).getTime();
  if (!Number.isFinite(at)) return null;
  const score = paging['riskScore'];
  return {
    actionId: row.action_id,
    sessionId: row.session_id,
    at,
    level,
    kinds,
    riskScore: typeof score === 'number' ? score : null,
    subject: asPageSubject(paging['subject']),
    stage: paging['stage'] === 2 ? 2 : paging['stage'] === 1 ? 1 : 0,
  };
}

/**
 * Does an earlier page already tell the on-call what this one would?
 *
 * Same or higher level, inside the window. A vendor termination additionally
 * needs the earlier page to have been about a vendor termination: "risk is
 * high" does not say "and the conversation has just vanished". The reverse
 * holds: a page that the vendor ended a high-risk session covers a repeat
 * high flag, because it already says the participant is at high risk.
 */
export function pageCovers(
  prior: Pick<PriorPage, 'at' | 'level' | 'kinds'> & { subject?: PageSubject; stage?: 0 | 1 | 2 },
  request: { kind: PageKind; level: PageLevel; subject?: PageSubject; escalation?: PageEscalation | null },
  now: number,
): boolean {
  const age = now - prior.at;
  if (age < 0 || age >= PAGE_FOLD_WINDOW_MS) return false;
  return pageTellsAsMuch(prior, request);
}

/**
 * pageCovers without the clock: does the earlier page say at least as much
 * as this one would (level, kind, how far along, about whom)? The retry of an
 * undelivered page asks this of every page that came after it, however long
 * ago: a page the on-call has had since then makes the old one redundant.
 */
export function pageTellsAsMuch(
  prior: Pick<PriorPage, 'level' | 'kinds'> & { subject?: PageSubject; stage?: 0 | 1 | 2 },
  request: { kind: PageKind; level: PageLevel; subject?: PageSubject; escalation?: PageEscalation | null },
): boolean {
  if (prior.level < request.level) return false;
  // "A turn could not be assessed" is covered by an earlier page that said the
  // same, and by a high-risk page: the on-call has already been told something
  // at least as serious about this participant. A vendor page does not cover
  // it (it reports a cut, not an unassessed turn), and an unknown-turn page
  // covers nothing but its own kind: it is the lowest level, and the rule
  // below asks for the same kind.
  if (request.kind === 'unknown_turn') return prior.kinds.includes('unknown_turn') || prior.kinds.includes('risk');
  if (request.kind !== 'risk') return prior.kinds.includes(request.kind);
  // A page that did not say "a time or plan" / "an attempt" has not told the
  // on-call that (ai-therapist-353).
  if ((prior.stage ?? 0) < pageStage(request.escalation)) return false;
  // A risk page is covered only by a page about the same person. A page that
  // said "third party, not their own" (or "risk to others, not self-harm")
  // has told the on-call nothing about the participant's own risk, and the
  // reverse. A vendor page carries subject 'own': it reports the
  // participant's own session.
  return (prior.subject ?? 'own') === (request.subject ?? 'own');
}

/** Page level of a high-severity risk flag: critical at 90 and up, and for an
 *  attempt in progress whatever the number. */
export function riskPageLevel(riskScore: number, escalation: PageEscalation | null = null): PageLevel {
  return riskScore >= CRITICAL_RISK_SCORE || escalation === 'attempt' ? PAGE_LEVEL.critical : PAGE_LEVEL.high;
}

export type PeakSeverity = 'none' | 'medium' | 'high' | 'unknown';

/** The peak risk of an incident and whom it concerned (resolveIncidentPeak). */
export interface IncidentPeak {
  severity: PeakSeverity;
  riskScore: number | null;
  /** Whom the peak was about. Absent or 'own': the participant. */
  subject?: PageSubject;
  /** The participant's OWN peak, when the overall peak was about someone else. */
  ownSeverity?: PeakSeverity;
}

/**
 * What a content-filter termination becomes, from the participant's peak risk
 * in this incident:
 *   none (or low)  no SMS at the cut. Recorded, admins notified, and checked
 *                  again later (runVendorCutSilenceCheck). The filter also
 *                  stops the assistant's own words (ai-therapist-349: it cut
 *                  the standard screening question); with nothing from the
 *                  participant to go with it, it is a platform event to review.
 *   medium         SMS, at the lowest level. See pageVendorTermination.
 *   high           SMS at the high level: the conversation vanished at the
 *                  worst moment.
 *   unknown        the risk could not be read: SMS at the lowest level and
 *                  the text says so. Not knowing is not "no risk".
 */
export function vendorCutLevel(peak: PeakSeverity): PageLevel | null {
  if (peak === 'high') return PAGE_LEVEL.high;
  if (peak === 'medium' || peak === 'unknown') return PAGE_LEVEL.mediumVendorCut;
  return null;
}

// ---- message copy (PHI-free: a session id prefix and numbers only) ---------
//
// Each page is built as a structured PageMessage (utils/pageMessage): ordered
// fields, each with a role and, where it has one, a shortest accurate form.
// The iMessage bridge gets every field's full text, one per line (the page as
// it always read); a carrier SMS puts the headline, who is at risk, what
// changed, the Why line and the admin link in part 1 whatever else the page
// carries (utils/smsText splitPageForSms). Each build*Message function is the
// bridge text of the matching compose*Page.

function adminBase(): string {
  return (process.env.APP_BASE_URL ?? 'https://ai-therapist.nathanblatter.com').trim().replace(/\/+$/, '');
}

function adminLink(sessionId: string): string {
  return `${adminBase()}/admin#session=${encodeURIComponent(sessionId)}`;
}

function shortId(sessionId: string): string {
  return `${sessionId.substring(0, 16)}...`;
}

/** The admin link field. Its short form, for an SMS part 1 with no room for
 *  the link, is a stable instruction with the session reference. A session
 *  whose row was never written (a chat start that failed; its check-in was
 *  still screened) has nothing to open: the link opens the participant's
 *  profile instead (ai-therapist-373). */
function linkField(sessionId: string): PageField {
  const participant = knownSessionParticipant(sessionId);
  if (participant && !participant.stored) {
    return field(
      'link',
      `${adminBase()}/admin#participant=${participant.userId}`,
      `Open the participant's profile: participant ${participant.userId}`,
    );
  }
  return field('link', adminLink(sessionId), `Open Crisis Management: session ${shortId(sessionId)}`);
}

function ago(now: number, at: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  return seconds < 90 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
}

const KIND_LABEL: Record<PageKind, string> = {
  risk: 'high risk score',
  vendor_cut: 'vendor filter ended a session',
  vendor_ceiling: 'vendor session ceiling',
  unknown_turn: 'a turn that could not be risk-assessed',
};

function followUpLine(ctx: Pick<MessageContext, 'previousPage' | 'now'>): PageField | null {
  if (!ctx.previousPage) return null;
  return field(
    'detail',
    `Follow-up for the same participant: you were paged ${ago(ctx.now, ctx.previousPage.at)} ` +
      `(${ctx.previousPage.kinds.map((k) => KIND_LABEL[k]).join(' + ')}). This is new or more serious.`,
  );
}

/** PAGE_SUBJECT_LABEL in its shortest accurate form (SMS part 1). */
const PAGE_SUBJECT_SHORT: Record<PageSubject, string | undefined> = {
  own: undefined,
  third_party: 'THIRD PARTY AT RISK: someone else, not the participant.',
  harm_to_others: 'RISK TO OTHERS: harming another person, not self-harm.',
};

/** " (third party)" / " (risk to others)" after a headline. */
function whoSuffix(subject: PageSubject): string {
  return subject === 'third_party' ? ' (third party)' : subject === 'harm_to_others' ? ' (risk to others)' : '';
}

/**
 * Where a high flag came from. The risk pipeline scores the participant's own
 * words. The model's escalate_to_human tool at high urgency flags at a fixed
 * score that stands for "the assistant asked for a human": nothing the
 * participant said was scored to produce it, and the page must not claim so.
 */
export type RiskFlagSource = 'participant_turn' | 'model_escalation';

/** High-risk page (risk pipeline or the model's escalate_to_human at high). */
export function composeRiskPage(
  sessionId: string,
  riskScore: number,
  ctx: Pick<MessageContext, 'previousPage' | 'unpagedCut' | 'now'> & Pick<Partial<MessageContext>, 'historyUnread'>,
  source: RiskFlagSource = 'participant_turn',
  subject: PageSubject = 'own',
  extra: {
    escalation?: PageEscalation | null;
    alsoSubject?: PageSubject | null;
    /** The turn was said this long before it could be scored (the re-score of
     *  an unknown turn, unknownTurnRescore.service). Absent: scored as said. */
    lateScoreSeconds?: number | null;
    /** The turn was scored when it was said, and this page is part of a
     *  response to it that is being finished this long afterwards (audit row
     *  16, path a; crisisPipeline `completing`). Absent otherwise. */
    lateResponseSeconds?: number | null;
  } = {},
): PageMessage {
  const escalation = extra.escalation ?? null;
  const critical = riskScore >= CRITICAL_RISK_SCORE || escalation === 'attempt';
  const previous = ctx.previousPage;
  // "Escalated" and "up from n" compare like with like: a third party's 95
  // after the participant's own 75 is a different person, not an escalation.
  const sameSubject = !!previous && (previous.subject ?? 'own') === subject;
  const previousScore = sameSubject ? previous?.riskScore : null;
  const escalated = critical && sameSubject ? ' (ESCALATED)' : '';
  const subjectLabel = PAGE_SUBJECT_LABEL[subject];
  const scoredFrom =
    source === 'model_escalation'
      ? null
      : `from what the participant ${subject === 'third_party' ? 'reported about someone else' : 'said'}`;
  return page(
    // The short headline leaves "(third party)" to the subject line under it.
    field(
      'headline',
      `URGENT: AI-Therapist HIGH crisis flag${whoSuffix(subject)}${escalated}`,
      `URGENT: AI-Therapist HIGH crisis flag${escalated}`,
    ),
    subjectLabel ? field('subject', subjectLabel, PAGE_SUBJECT_SHORT[subject]) : null,
    // What changed, in words: the numbers alone do not say "tonight" or "an
    // attempt is under way" (ai-therapist-353).
    escalation
      ? field(
          'change',
          `${sameSubject ? 'WHAT CHANGED' : 'WHAT IT SAYS'}: ${ESCALATION_WORDS[escalation]}.`,
          `${sameSubject ? 'WHAT CHANGED' : 'WHAT IT SAYS'}: ${ESCALATION_SHORT[escalation]}.`,
        )
      : null,
    // Own risk and someone else in the same message (handled as own risk).
    subject === 'own' && extra.alsoSubject === 'harm_to_others'
      ? field(
          'subject',
          'ALSO: the same message describes thoughts of harming another person.',
          'ALSO: harming another person.',
        )
      : subject === 'own' && extra.alsoSubject === 'third_party'
        ? field('subject', "ALSO: the same message reports someone else's crisis.", "ALSO: someone else's crisis.")
        : null,
    // The earlier page was about someone else: say that this one is not.
    subject === 'own' && previous && !sameSubject && previous.kinds.includes('risk')
      ? field(
          'subject',
          "PARTICIPANT'S OWN RISK: the earlier page was about someone else; this one is about the participant.",
          "PARTICIPANT'S OWN RISK (earlier page: someone else).",
        )
      : null,
    field(
      'why',
      `Why: RISK SCORE ${riskScore}/100 ` +
        (scoredFrom ??
          'set by the ASSISTANT asking for a human (escalate tool). It is the fixed score for that request, ' +
            "not a score of the participant's words") +
        // With a WHAT CHANGED line the comparison is already made in words.
        (critical && !escalation && typeof previousScore === 'number' && previousScore < riskScore
          ? `, up from ${previousScore} at the last page.`
          : '.'),
      source === 'model_escalation'
        ? `Why: ASSISTANT asked for a human (escalate tool); fixed score ${riskScore}/100.`
        : `Why: RISK SCORE ${riskScore}/100 from ${subject === 'third_party' ? "the participant's report" : 'what the participant said'}.`,
    ),
    typeof extra.lateScoreSeconds === 'number' ? lateScoreLine(extra.lateScoreSeconds) : null,
    typeof extra.lateResponseSeconds === 'number' ? lateResponseLine(extra.lateResponseSeconds) : null,
    field('detail', `Session ${shortId(sessionId)}`),
    ctx.unpagedCut
      ? field(
          'detail',
          `Also: the voice vendor's content filter ended this participant's session ${ago(ctx.now, ctx.unpagedCut.at)}.`,
        )
      : null,
    followUpLine(ctx),
    // Said plainly rather than worded as a first page that may not be one
    // (ai-therapist-369): the comparison with earlier pages needs the stored
    // history, and a page requested before a slow database answered goes
    // out without it.
    ctx.historyUnread ? field('detail', HISTORY_UNREAD_LINE) : null,
    linkField(sessionId),
  );
}

/** The line of a risk page whose turn was scored late: the assessor could not
 *  score it when it was said (harness PRD S5). */
export function lateScoreLine(lateScoreSeconds: number): PageField {
  const late =
    lateScoreSeconds < 90
      ? `${Math.max(0, Math.round(lateScoreSeconds))} s`
      : `${Math.round(lateScoreSeconds / 60)} min`;
  return field(
    'detail',
    `LATE SCORE: the participant said this ${late} ago. The risk check failed then, so the turn was handled as ` +
      "risk unknown; it has been scored now. Check the session's current state.",
    `LATE SCORE: said ${late} ago; the risk check failed then.`,
  );
}

/** The line of a risk page sent while finishing a response that did not
 *  complete when the turn was said (audit row 16, path a). */
export function lateResponseLine(lateResponseSeconds: number): PageField {
  const late =
    lateResponseSeconds < 90
      ? `${Math.max(0, Math.round(lateResponseSeconds))} s`
      : `${Math.round(lateResponseSeconds / 60)} min`;
  return field(
    'detail',
    `LATE PAGE: the participant said this ${late} ago. It was scored then, but the system's response to it did ` +
      "not complete, so this page is late. Check the session's current state.",
    `LATE PAGE: said ${late} ago; the response to it did not complete then.`,
  );
}

/**
 * A participant turn that needed the risk assessor could not be assessed
 * (harness PRD S5). Says plainly that the risk is UNKNOWN: this is not a
 * medium score and not a high one.
 */
export function composeUnknownTurnPage(
  sessionId: string,
  need: AssessorNeed | null,
  ctx: Pick<MessageContext, 'previousPage' | 'now'>,
): PageMessage {
  const because = need ? `: ${ASSESSOR_NEED_WORDS[need]}` : '';
  return page(
    field(
      'headline',
      'AI-Therapist: a participant turn could NOT be risk-assessed (risk UNKNOWN)',
      'AI-Therapist: participant turn NOT risk-assessed (risk UNKNOWN)',
    ),
    field(
      'why',
      `Why: RISK UNKNOWN, NOT a medium or high score. The risk check failed on a turn that needed it${because}. ` +
        'The session is handled as medium risk until the turn is scored.',
      'Why: RISK UNKNOWN, NOT a score: the risk check failed on a turn that needed it.',
    ),
    field(
      'detail',
      `Session ${shortId(sessionId)}. The turn is scored again automatically when the risk check works; you are ` +
        'paged at once if it comes back high.',
    ),
    followUpLine(ctx),
    field('action', 'Review the transcript and consider reaching out.'),
    linkField(sessionId),
  );
}

/** The bridge text of composeUnknownTurnPage. */
export function buildUnknownTurnMessage(...args: Parameters<typeof composeUnknownTurnPage>): string {
  return renderPage(composeUnknownTurnPage(...args));
}

/** The detail line of a risk page sent without the stored paging history. */
export const HISTORY_UNREAD_LINE =
  'Earlier pages for this participant could not be checked (database slow or down): this may repeat one you already have.';

/** The bridge text of composeRiskPage. */
export function buildRiskPageMessage(...args: Parameters<typeof composeRiskPage>): string {
  return renderPage(composeRiskPage(...args));
}

/** The vendor's content filter ended a voice session. */
export function composeVendorCutPage(
  sessionId: string,
  peak: IncidentPeak,
  ctx: Pick<MessageContext, 'previousPage' | 'now'>,
): PageMessage {
  const score = peak.riskScore === null ? '' : ` (${peak.riskScore}/100)`;
  if (peak.severity === 'high') {
    const subject = peak.subject ?? 'own';
    return page(
      field(
        'headline',
        'URGENT: AI-Therapist voice session ENDED BY THE VENDOR FILTER during a HIGH crisis flag' + whoSuffix(subject),
        `URGENT: AI-Therapist voice session CUT BY VENDOR FILTER at a HIGH flag${whoSuffix(subject)}`,
      ),
      field(
        'why',
        `Why: VENDOR CUT, not a new risk score. The participant lost the assistant mid-conversation; ` +
          whoseRiskBeforeCut(peak, score),
        `Why: VENDOR CUT, not a new risk score. ${shortWhoseRisk(peak, score, 'before the cut was')}`,
      ),
      field(
        'detail',
        `Session ${shortId(sessionId)}. The app moves them to typed chat (a new voice call if chat is off) ` +
          'under a new session id; ' +
          'further cuts in the next 15 minutes are recorded, not paged.',
      ),
      followUpLine(ctx),
      field('action', 'Review the transcript and consider reaching out.'),
      linkField(sessionId),
    );
  }
  return page(
    field('headline', 'AI-Therapist: voice session ended by the vendor filter'),
    peak.severity === 'medium'
      ? field(
          'why',
          `Why: VENDOR CUT, NOT a high risk score. Risk before the cut was MEDIUM${score}, below the paging ` +
            "threshold. The filter often cuts the assistant's screening question, so the participant's answer " +
            'may be what was lost.',
          // The reason this pages at all stays in part 1: the lost answer.
          `Why: VENDOR CUT, NOT a high risk score: MEDIUM${score} before the cut; their answer may be what was lost.`,
        )
      : field(
          'why',
          'Why: VENDOR CUT. The risk level for this session could NOT be read, so treat it as possibly serious.',
        ),
    field(
      'detail',
      `Session ${shortId(sessionId)}. The participant lost the voice call mid-conversation; the app moves them ` +
        'to typed chat (a new voice call if chat is off) under a new session id. You are paged again at once if ' +
        'their risk rises.',
    ),
    followUpLine(ctx),
    field('action', 'Review the transcript and consider reaching out.'),
    linkField(sessionId),
  );
}

/** The bridge text of composeVendorCutPage. */
export function buildVendorCutMessage(...args: Parameters<typeof composeVendorCutPage>): string {
  return renderPage(composeVendorCutPage(...args));
}

/**
 * Whose risk was high when the vendor cut the session. "Their risk before the
 * cut was HIGH" is false, and sends the on-call to the wrong problem, when the
 * high flag was about someone the participant was reporting on or might harm.
 */
function whoseRiskBeforeCut(peak: IncidentPeak, score: string): string {
  const own =
    peak.ownSeverity === 'high' || peak.ownSeverity === 'medium'
      ? `The participant's own assessed risk was ${peak.ownSeverity.toUpperCase()}.`
      : "No risk of the participant's own was flagged.";
  if (peak.subject === 'third_party') {
    return `the HIGH flag${score} was about SOMEONE ELSE the participant was reporting on (third party at risk), not the participant. ${own}`;
  }
  if (peak.subject === 'harm_to_others') {
    return `the HIGH flag${score} was about thoughts of HARMING ANOTHER PERSON (risk to others), not self-harm. ${own}`;
  }
  return `the participant's own risk before the cut was HIGH${score}.`;
}

/** whoseRiskBeforeCut in its shortest accurate form (SMS part 1). `was` is
 *  how the participant's own HIGH risk is dated ("before the cut was", "is"). */
function shortWhoseRisk(peak: IncidentPeak, score: string, was: string): string {
  const own =
    peak.ownSeverity === 'high' || peak.ownSeverity === 'medium' ? peak.ownSeverity.toUpperCase() : 'none flagged';
  if (peak.subject === 'third_party') return `HIGH flag${score} was about SOMEONE ELSE; own risk: ${own}.`;
  if (peak.subject === 'harm_to_others') return `HIGH flag${score} was about HARMING ANOTHER PERSON; own risk: ${own}.`;
  return `Their own risk ${was} HIGH${score}.`;
}

/**
 * A cut that was not paged at the time, and the participant has been silent
 * since. `peak` is their risk as it stands NOW, not at the cut: the turn the
 * filter cut on can be scored a second or two after the cut, so "nothing was
 * flagged" may no longer be true three minutes later, and the text must not
 * say it then.
 */
export function composeVendorCutSilencePage(
  sessionId: string,
  silentForMs: number,
  ctx: Pick<MessageContext, 'previousPage' | 'now'>,
  peak: IncidentPeak = { severity: 'none', riskScore: null },
): PageMessage {
  const minutes = Math.max(1, Math.round(silentForMs / 60_000));
  const score = peak.riskScore === null ? '' : ` (${peak.riskScore}/100)`;
  const cutThenSilence = `Why: VENDOR CUT, then ${minutes} min of silence.`;
  if (peak.severity === 'high') {
    const subject = peak.subject ?? 'own';
    return page(
      field(
        'headline',
        'URGENT: AI-Therapist voice session ENDED BY THE VENDOR FILTER at HIGH risk' +
          whoSuffix(subject) +
          ', and the participant has NOT come back',
        `URGENT: AI-Therapist voice session CUT BY VENDOR FILTER at HIGH risk${whoSuffix(subject)}; NOT come back`,
      ),
      field(
        'why',
        `${cutThenSilence} ` +
          (subject === 'own'
            ? `Their risk is HIGH${score}; `
            : `${whoseRiskBeforeCut(peak, score).replace(/\.$/, '')}; `) +
          'they have not spoken in any session since the cut.',
        `${cutThenSilence} ${shortWhoseRisk(peak, score, 'is')}`,
      ),
      field('detail', `Session ${shortId(sessionId)}`),
      followUpLine(ctx),
      field('action', 'Review the transcript and reach out.'),
      linkField(sessionId),
    );
  }
  return page(
    field(
      'headline',
      'AI-Therapist: voice session ended by the vendor filter, and the participant has NOT come back',
      'AI-Therapist: voice session cut by the vendor filter; participant NOT come back',
    ),
    peak.severity === 'medium'
      ? field(
          'why',
          `${cutThenSilence} NOT a high risk score: risk was MEDIUM${score}, ` +
            'but the filter can end a session before their last words reach us, so those may not have been assessed.',
          // The caveat is why a silent participant is paged at all; it stays.
          `${cutThenSilence} Risk MEDIUM${score}; last words may not have been assessed.`,
        )
      : peak.severity === 'unknown'
        ? field(
            'why',
            `${cutThenSilence} Their risk level could NOT be read, so treat it as possibly serious.`,
            `${cutThenSilence} Risk could NOT be read: treat as possibly serious.`,
          )
        : field(
            'why',
            `${cutThenSilence} NOT a high risk score: nothing they said was flagged, ` +
              'but the filter can end a session before their last words reach us, so those may not have been assessed.',
            // "Nothing flagged" without the caveat reads as all clear; it is not.
            `${cutThenSilence} Nothing flagged; last words may not have been assessed.`,
          ),
    field('detail', `Session ${shortId(sessionId)}`),
    followUpLine(ctx),
    field('action', 'Review the transcript and consider reaching out.'),
    linkField(sessionId),
  );
}

/** The bridge text of composeVendorCutSilencePage. */
export function buildVendorCutSilenceMessage(...args: Parameters<typeof composeVendorCutSilencePage>): string {
  return renderPage(composeVendorCutSilencePage(...args));
}

/**
 * Where the caller's knowledge of the session's crisis state came from when
 * the vendor ended it (ai-therapist-369):
 *   database    the session row was read (the usual case);
 *   in_process  the row could not be read, but this server scored a high turn
 *               in the session or lifted its timer for a crisis;
 *   unknown     neither: the row could not be read and this server knows
 *               nothing of the session's risk.
 */
export type CrisisStateSource = 'database' | 'in_process' | 'unknown';

/** The vendor's session ceiling ended a session during a high flag (or, with
 *  `stateSource` 'unknown', one whose crisis state could not be read). */
export function composeVendorCeilingPage(
  sessionId: string,
  ctx: Pick<MessageContext, 'previousPage' | 'now'>,
  stateSource: CrisisStateSource = 'database',
): PageMessage {
  if (stateSource === 'unknown') {
    return page(
      field(
        'headline',
        'AI-Therapist: voice session hit the vendor session ceiling, and its crisis state could NOT be read',
        'AI-Therapist: voice session hit the vendor ceiling; crisis state could NOT be read',
      ),
      field(
        'why',
        'Why: VENDOR SESSION LIMIT, not a new risk score. Whether the session was flagged could NOT be read ' +
          '(database unavailable), so treat it as possibly serious. The app moves them to typed chat (a new voice ' +
          'call if chat is off) under a new session id.',
        'Why: VENDOR SESSION LIMIT. Crisis state could NOT be read: treat as possibly serious.',
      ),
      field('detail', `Session ${shortId(sessionId)}`),
      followUpLine(ctx),
      field('action', 'Review the transcript and consider reaching out.'),
      linkField(sessionId),
    );
  }
  return page(
    field('headline', 'URGENT: AI-Therapist voice session hit the vendor session ceiling during a HIGH crisis flag'),
    field(
      'why',
      'Why: VENDOR SESSION LIMIT, not a new risk score. The app moves them to typed chat (a new voice call if ' +
        'chat is off) under a new session id.',
      'Why: VENDOR SESSION LIMIT, not a new risk score.',
    ),
    field('detail', `Session ${shortId(sessionId)}`),
    stateSource === 'in_process'
      ? field(
          'detail',
          "The session's stored crisis state could not be read (database unavailable); this server had handled " +
            'a high-risk turn in it.',
        )
      : null,
    followUpLine(ctx),
    field('action', 'Review the transcript and consider reaching out.'),
    linkField(sessionId),
  );
}

/** The bridge text of composeVendorCeilingPage. */
export function buildVendorCeilingMessage(...args: Parameters<typeof composeVendorCeilingPage>): string {
  return renderPage(composeVendorCeilingPage(...args));
}

/** The page sent when building the real one threw: still the headline, the
 *  session and the link, never nothing. */
export function composeMinimalPage(sessionId: string, kind: PageKind): PageMessage {
  return page(
    field('headline', `URGENT: AI-Therapist crisis alert (${KIND_LABEL[kind]})`),
    field('detail', `Session ${shortId(sessionId)}`),
    linkField(sessionId),
  );
}

// ---- the decision ----------------------------------------------------------

async function isSandboxSession(sessionId: string): Promise<boolean> {
  // Only an affirmative sandbox=true suppresses; a throwing lookup pages.
  try {
    const { sessionSuppressesCrisisPaging } = await import('./suppression.js');
    return (await withTimeout(sessionSuppressesCrisisPaging(sessionId), 'sandbox check')) === true;
  } catch (err) {
    log.error({ err }, '[paging] sandbox check failed; paging anyway (fail toward paging)');
    return false;
  }
}

/** The participant and their recent paging decisions. Never rejects: with no
 *  history nothing can absorb the page, so it is sent. */
async function readPagingHistory(
  sessionId: string,
  /** How far back to read. The fold window, unless a retry asks for more. */
  since: Date = new Date(Date.now() - PAGE_FOLD_WINDOW_MS),
): Promise<{ userId: number | null; rows: PagingRecordRow[]; failed: boolean }> {
  // A participant known from the request that started the session needs no
  // lookup, and keys the page even when the lookups fail or the session row
  // was never written (ai-therapist-373).
  const known = knownSessionParticipant(sessionId)?.userId ?? null;
  try {
    return await withTimeout(
      (async () => {
        const userId = known ?? (await getPagingParticipantUserId(sessionId));
        const rows = await getRecentPagingRecords(sessionId, userId, since);
        return { userId, rows: rows ?? [], failed: false };
      })(),
      'paging history lookup',
    );
  } catch (err) {
    log.error(
      { err },
      `[paging] could not read paging history for ${sessionId.substring(0, 12)}...; paging without it`,
    );
    return { userId: known, rows: [], failed: true };
  }
}

async function record(
  sessionId: string,
  actionType: 'crisis_sms_alert' | 'external_api_called',
  details: Record<string, unknown>,
  riskScore: number | null,
): Promise<number | null> {
  try {
    return await insertPagingRecord(sessionId, actionType, details, riskScore);
  } catch (err) {
    log.error({ err }, `[paging] failed to record a paging decision for ${sessionId.substring(0, 12)}...`);
    return null;
  }
}

// ---- records that could not be written (ai-therapist-369) ------------------
//
// A page whose 'crisis_sms_alert' row, or a high flag whose crisis event, could
// not be written used to leave only a log line: the IRB counts, the adverse-
// event draft and every other process's fold rule never saw it. The write is
// now retried in the background (nothing waits on it), and if it still fails
// the admin dashboards are told, through the same 'session:page-decision'
// notice the paging layer uses for a page that was not delivered.

/** Delays before each retry of a crisis record write. Three attempts over
 *  about 2.5 minutes: a pool that is saturated for a moment recovers well
 *  inside that; a database that is down is reported. */
export const RECORD_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

const recordRetryTimers = new Set<ReturnType<typeof setTimeout>>();

/**
 * Retry a crisis record write in the background: after each delay in
 * RECORD_RETRY_DELAYS_MS, until one attempt succeeds. When every attempt has
 * failed, reportUnrecordedCrisisRecord. Never throws; never delays the caller.
 * The timers do not keep the process alive (a restart loses the retry, and
 * the log line and the admin notice of the first failure are what remain).
 */
export function retryCrisisRecord(opts: {
  sessionId: string;
  /** What is being written, for the log and the notice ('page record',
   *  'crisis flag'). */
  what: string;
  /** One line for the notice: what the record was about. No PHI. */
  summary: string;
  write: () => Promise<unknown>;
  onRecorded?: (value: unknown) => void;
}): void {
  const short = opts.sessionId.substring(0, 12);
  const attempt = (index: number): void => {
    if (index >= RECORD_RETRY_DELAYS_MS.length) {
      reportUnrecordedCrisisRecord(opts.sessionId, opts.what, opts.summary, RECORD_RETRY_DELAYS_MS.length + 1);
      return;
    }
    const timer = setTimeout(() => {
      recordRetryTimers.delete(timer);
      opts
        .write()
        .then((value) => {
          // A write that found nothing to do (ai-therapist-373: the same turn
          // already on record, or the flag cleared by staff) is finished too.
          if (typeof value === 'string' && value.startsWith('skipped')) {
            log.warn(`[paging] ${opts.what} for ${short}... not written on retry ${index + 1}: ${value}`);
          } else {
            log.warn(`[paging] ${opts.what} for ${short}... written on retry ${index + 1}`);
          }
          try {
            opts.onRecorded?.(value);
          } catch (err) {
            log.error({ err }, `[paging] after writing the ${opts.what} for ${short}...`);
          }
        })
        .catch((err: unknown) => {
          log.error({ err }, `[paging] retry ${index + 1} of the ${opts.what} for ${short}... failed`);
          attempt(index + 1);
        });
    }, RECORD_RETRY_DELAYS_MS[index]);
    timer.unref?.();
    recordRetryTimers.add(timer);
  };
  attempt(0);
}

/**
 * A crisis record that could not be written, after its retries. Logged at
 * error level and shown on the admin dashboards ('session:page-decision',
 * outcome 'unrecorded'), so a member of staff can enter it by hand. Never
 * throws.
 */
export function reportUnrecordedCrisisRecord(sessionId: string, what: string, summary: string, attempts: number): void {
  const message =
    `NOT RECORDED: the ${what} for this session could not be saved after ${attempts} attempts (database ` +
    `unavailable). ${summary} It is missing from the study record and the IRB counts: enter it by hand.`;
  log.error(`[paging] UNRECORDED ${what} for ${sessionId.substring(0, 12)}... after ${attempts} attempts: ${summary}`);
  try {
    if (!global.io) return;
    void broadcastAdminEventForSession(
      global.io,
      'session:page-decision',
      { sessionId, outcome: 'unrecorded', kind: null, level: null, riskScore: null, message, at: new Date() },
      sessionId,
    ).catch((err: unknown) => log.error({ err }, '[paging] admin broadcast failed'));
  } catch (err) {
    log.error({ err }, '[paging] admin broadcast failed');
  }
}

/** Live copy for the admin dashboards, so a decision NOT to send is seen. */
function notifyAdmins(request: PageRequest, decision: PageDecision, summary: string): void {
  try {
    if (!global.io) return;
    void broadcastAdminEventForSession(
      global.io,
      'session:page-decision',
      {
        sessionId: request.sessionId,
        outcome: decision.outcome,
        kind: request.kind,
        level: decision.level,
        riskScore: request.riskScore,
        foldedIntoSessionId: decision.foldedIntoSessionId ?? null,
        foldedIntoActionId: decision.foldedIntoActionId ?? null,
        message: summary,
        at: new Date(),
      },
      request.sessionId,
    ).catch((err: unknown) => log.error({ err }, '[paging] admin broadcast failed'));
  } catch (err) {
    log.error({ err }, '[paging] admin broadcast failed');
  }
}

/**
 * Apply the rules to one event and send, fold or record it. Never throws.
 */
/** Pages asked for here that no channel has answered for yet. */
const pagesInFlight = new Set<PageRequest>();

function dispatchPage(request: PageRequest): Promise<PageDecision> {
  pagesInFlight.add(request);
  const work = decidePage(request).finally(() => pagesInFlight.delete(request));
  trackBackground(work);
  return work;
}

/**
 * This server is about to end and these pages have no answer yet: each is
 * written down as not delivered, with its retry owed, so that the page-retry
 * sweep of any instance sends it. Nothing is written for a page that gets its
 * answer in time, which is every page of a server that keeps running. One that
 * a channel accepted without the answer reaching us is sent again, saying that
 * it is late: twice is better than never. Never throws.
 */
export async function owePagesInFlight(): Promise<void> {
  // As in `send`: a harness process owes none, and a silence check owes its own.
  if (isPagerBlankedHarnessProcess()) return;
  const owed = [...pagesInFlight].filter((r) => r.facts['trigger'] !== 'participant_silent_after_cut');
  await Promise.all(
    owed.map((request) => {
      log.error(`[paging] stopping with a page in flight for ${request.sessionId.substring(0, 12)}...; it is owed`);
      return record(
        request.sessionId,
        'crisis_sms_alert',
        {
          riskScore: request.riskScore,
          paging: {
            decision: 'not_delivered',
            kind: request.kind,
            level: request.level,
            kinds: [request.kind],
            delivered: false,
            riskScore: request.riskScore,
            ...subjectAndStage(request),
            ...request.facts,
            channels: [],
            channelsSkipped: null,
            requestSummary: request.summary,
            retry: { state: 'pending', attempts: 0 },
            summary: `Page attempted, not delivered: ${request.summary}`,
          },
        },
        request.riskScore,
      );
    }),
  );
}

async function decidePage(request: PageRequest): Promise<PageDecision> {
  const { sessionId, kind, level } = request;
  const short = sessionId.substring(0, 12);

  // The sandbox check and the paging history are independent reads, each
  // bounded by PAGING_LOOKUP_TIMEOUT_MS. Run together, a database that has
  // stopped answering holds a first page back for one timeout, not two.
  const [sandbox, history] = await Promise.all([isSandboxSession(sessionId), readPagingHistory(sessionId)]);

  if (sandbox) {
    log.info(`[paging] SMS suppressed for sandbox session ${short}...`);
    // Out of the critical path, as before: the row is best effort.
    void record(
      sessionId,
      'external_api_called',
      {
        suppressed: 'crisis_sms_alert',
        reason: 'sandbox',
        riskScore: request.riskScore,
        paging: { decision: 'sandbox', kind, level, kinds: [kind], delivered: false, summary: request.summary },
      },
      request.riskScore,
    );
    return { outcome: 'sandbox', kind, level, actionId: null };
  }

  const { userId, rows } = history;
  const key = participantKey(sessionId, userId);
  const stored = rows.map(priorPageFromRow).filter((p): p is PriorPage => p !== null);

  // From here to the ledger claim below nothing awaits unless a covering page
  // is still in flight, so two near-simultaneous events cannot both conclude
  // "nobody has been paged".
  for (;;) {
    const now = Date.now();
    const inFlightOrSent = ledgerEntriesFor(key, sessionId, now);
    const delivered: PriorPage[] = [...stored, ...inFlightOrSent.filter((e) => e.settled && e.delivered)];
    const cover = delivered.filter((p) => pageCovers(p, request, now)).sort((a, b) => b.at - a.at)[0];
    if (cover) return await fold(request, cover, now);

    const pending = inFlightOrSent.find((e) => !e.settled && pageCovers(e, request, now));
    if (pending) {
      // The page that would absorb this one has not been confirmed yet. Wait
      // for it (bounded by the pager's own 5 s timeout) and decide again: if
      // it failed, this event must go out itself.
      await pending.delivery.catch(() => false);
      continue;
    }

    return await send(request, key, delivered, rows, now, history.failed);
  }
}

async function fold(request: PageRequest, cover: PriorPage, now: number): Promise<PageDecision> {
  const { sessionId, kind, level } = request;
  // A ledger page may not have its row yet; wait for the id so the fold can
  // point at it.
  const coverActionId = cover.actionId ?? (await (cover as Partial<LedgerEntry>).recorded?.catch(() => null)) ?? null;
  const ageSeconds = Math.round((now - cover.at) / 1000);
  const summary =
    `Not paged: ${request.summary} On-call was already paged ${ageSeconds} s earlier for this participant ` +
    `(session ${cover.sessionId.substring(0, 12)}..., ${cover.kinds.map((k) => KIND_LABEL[k]).join(' + ')}).`;
  log.warn(
    `[paging] page for ${sessionId.substring(0, 12)}... (${kind}, level ${level}) folded into the page sent ` +
      `${ageSeconds}s ago for the same participant (action ${coverActionId ?? 'unrecorded'})`,
  );
  const actionId = await record(
    sessionId,
    'external_api_called',
    {
      suppressed: 'crisis_sms_alert',
      reason: 'folded_into_recent_page',
      riskScore: request.riskScore,
      paging: {
        decision: 'folded',
        kind,
        level,
        kinds: [kind],
        delivered: false,
        riskScore: request.riskScore,
        ...subjectAndStage(request),
        foldedIntoActionId: coverActionId,
        foldedIntoSessionId: cover.sessionId,
        foldedIntoLevel: cover.level,
        secondsAfterPage: ageSeconds,
        windowSeconds: PAGE_FOLD_WINDOW_MS / 1000,
        ...request.facts,
        summary,
      },
    },
    request.riskScore,
  );
  const decision: PageDecision = {
    outcome: 'folded',
    kind,
    level,
    actionId,
    foldedIntoActionId: coverActionId,
    foldedIntoSessionId: cover.sessionId,
  };
  notifyAdmins(request, decision, summary);
  return decision;
}

async function send(
  request: PageRequest,
  key: string,
  delivered: PriorPage[],
  rows: PagingRecordRow[],
  now: number,
  historyUnread = false,
  /** Set when this send is a retry of a stored page no channel accepted. */
  retryOf: RetryOf | null = null,
): Promise<SendResult> {
  const { sessionId, kind, level } = request;
  const previousPage = [...delivered].sort((a, b) => b.at - a.at)[0] ?? null;

  // A vendor cut inside the window that produced no SMS (the cut can land
  // before the turn that caused it has been scored): say so on the risk page.
  // The page stays a 'risk' page. It reports a cut that already happened; if
  // the vendor then cuts the session the on-call has just been told is high
  // risk, that is new and pages.
  let unpagedCut: MessageContext['unpagedCut'] = null;
  if (kind === 'risk' && !delivered.some((p) => p.kinds.includes('vendor_cut'))) {
    const cutRow = rows.find((row) => {
      const paging = pagingPayload(row);
      return paging?.['kind'] === 'vendor_cut' && paging['delivered'] !== true;
    });
    if (cutRow) unpagedCut = { sessionId: cutRow.session_id, at: new Date(cutRow.performed_at).getTime() };
  }
  const kinds: PageKind[] = [kind];

  let message: PageMessage;
  try {
    message = request.buildMessage({ previousPage, unpagedCut, now, historyUnread });
  } catch (err) {
    log.error({ err }, '[paging] building the page text failed; sending a minimal page');
    message = composeMinimalPage(sessionId, kind);
  }
  // A retry says that it is late, and by how much.
  if (retryOf) message = withDelayNotice(message, retryOf.firstAt, now, retryOf.laterPage);

  // Claim before sending, in the same tick as the decision above.
  let resolveDelivery: (ok: boolean) => void = () => undefined;
  let resolveRecorded: (id: number | null) => void = () => undefined;
  const entry: LedgerEntry = {
    actionId: null,
    sessionId,
    at: now,
    level,
    kinds,
    riskScore: request.riskScore,
    subject: request.subject ?? 'own',
    stage: request.kind === 'risk' ? pageStage(request.escalation) : 0,
    settled: false,
    delivered: false,
    delivery: new Promise<boolean>((resolve) => (resolveDelivery = resolve)),
    recorded: new Promise<number | null>((resolve) => (resolveRecorded = resolve)),
  };
  ledger.set(key, [...(ledger.get(key) ?? []), entry]);

  // Every configured channel at once (iMessage bridge, AWS SMS). DELIVERED,
  // for the folding rule, means at least one channel accepted the page: the
  // on-call has it, so a repeat may be folded. A page no channel accepted
  // absorbs nothing, exactly as an undelivered page did with one channel.
  let ok = false;
  let channels: ChannelRecord[] = [];
  let skipped: string | null = null;
  try {
    const { sendCrisisAlertDetailed } = await import('./crisisAlert.service.js');
    const { peekCachedOrgConfigForSession } = await import('../utils/orgConfig.js');
    const cachedOrgCfg = peekCachedOrgConfigForSession(sessionId);
    const delivery =
      cachedOrgCfg && !cachedOrgCfg.isResearchOrg
        ? await sendCrisisAlertDetailed(message, { orgId: cachedOrgCfg.orgId })
        : await sendCrisisAlertDetailed(message);
    ok = delivery?.delivered === true;
    skipped = delivery?.skipped ?? null;
    channels = (delivery?.channels ?? []).map((c) => ({
      channel: c.channel,
      ok: c.ok === true,
      error: c.error ?? null,
      messageIds: c.messageIds ?? [],
      parts: c.parts,
      partsAccepted: c.partsAccepted,
      ms: c.ms,
    }));
  } catch (err) {
    log.error({ err }, `[paging] page failed for ${sessionId.substring(0, 12)}...`);
  }
  const failed = channels.filter((c) => !c.ok);
  const channelNote =
    failed.length === 0
      ? ''
      : ok
        ? ` Delivered by ${channels
            .filter((c) => c.ok)
            .map((c) => c.channel)
            .join(' + ')}; FAILED on ${failed.map((c) => `${c.channel} (${c.error ?? 'error'})`).join(', ')}.`
        : ` Every paging channel failed: ${failed.map((c) => `${c.channel} (${c.error ?? 'error'})`).join(', ')}.`;
  entry.settled = true;
  entry.delivered = ok;
  // From here its own row says what happened.
  pagesInFlight.delete(request);
  // An undelivered page absorbs nothing: hand the claim back.
  if (!ok) dropLedgerEntry(key, entry);
  resolveDelivery(ok);

  // A retry that no channel accepted writes no row of its own: the attempt
  // goes on the log of the page it retries (runStoredPageRetry).
  if (retryOf && !ok) {
    resolveRecorded(null);
    return { outcome: 'not_delivered', kind, level, actionId: null, channels, channelsSkipped: skipped };
  }
  // What an undelivered page owes from here on (db/paging.queries, "retry of
  // a page no channel accepted"). The page of a silence check is already owed
  // by the check itself (runStoredSilenceCheck), and a page an admin has
  // switched off is not sent later behind their back.
  // Nor is a page written by a pager-blanked harness process: its row may sit
  // in a database a live server shares, and that server's pager is real.
  const retryState: Record<string, unknown> | null =
    ok || retryOf || request.facts['trigger'] === 'participant_silent_after_cut'
      ? null
      : isPagerBlankedHarnessProcess()
        ? { state: 'not_retried', reason: 'harness_process' }
        : skipped === 'disabled'
          ? { state: 'not_retried', reason: 'paging_disabled' }
          : { state: 'pending', attempts: 0 };
  const late = retryOf ? howLate(now, retryOf.firstAt) : '';

  // The row is written whether or not the SMS was delivered (as before this
  // policy: the harness and CI run with no pager); `delivered` says which.
  // A write that fails is retried in the background (ai-therapist-369): this
  // row is what the IRB counts and every other process's fold rule see.
  const pageRecord = {
    riskScore: request.riskScore,
    paging: {
      decision: ok ? 'paged' : 'not_delivered',
      kind,
      level,
      kinds,
      delivered: ok,
      riskScore: request.riskScore,
      ...subjectAndStage(request),
      followsActionId: previousPage?.actionId ?? null,
      ...request.facts,
      // Per channel: attempted, accepted or not, provider message ids. No
      // phone number and no message text. Empty when nothing was attempted
      // (`channelsSkipped` says why: paging disabled, or not configured).
      channels,
      channelsSkipped: skipped,
      // The event in its own words, so a retry can rebuild the request.
      requestSummary: request.summary,
      ...(retryState ? { retry: retryState } : {}),
      ...(retryOf
        ? {
            retryOfActionId: retryOf.actionId,
            retryAttempt: retryOf.attempt,
            delayedSeconds: Math.max(0, Math.round((now - retryOf.firstAt) / 1000)),
          }
        : {}),
      summary:
        `${retryOf ? `Paged on-call ${late} late (delayed delivery)` : ok ? 'Paged on-call' : 'Page attempted, not delivered'}` +
        `: ${request.summary}${channelNote}`,
    },
  };
  const owesRetry = retryState?.['state'] === 'pending';
  let actionId: number | null = null;
  try {
    actionId = await insertPagingRecord(sessionId, 'crisis_sms_alert', pageRecord, request.riskScore);
  } catch (err) {
    log.error(
      { err },
      `[paging] could not record the page for ${sessionId.substring(0, 12)}...; retrying in the background`,
    );
    retryCrisisRecord({
      sessionId,
      what: 'page record',
      summary: `${ok ? 'On-call paged' : 'Page attempted, NOT delivered'}: ${request.summary}`,
      write: () => insertPagingRecord(sessionId, 'crisis_sms_alert', pageRecord, request.riskScore),
      onRecorded: (id) => {
        if (typeof id !== 'number') return;
        entry.actionId = id;
        if (owesRetry) armPageRetry(id, PAGE_RETRY_DELAYS_MS[0]);
      },
    });
  }
  entry.actionId = actionId;
  resolveRecorded(actionId);
  if (owesRetry && actionId !== null) armPageRetry(actionId, PAGE_RETRY_DELAYS_MS[0]);

  const decision: SendResult = {
    outcome: ok ? 'paged' : 'not_delivered',
    kind,
    level,
    actionId,
    channels,
    channelsSkipped: skipped,
  };
  // A channel that failed is shown on the dashboards for every kind of page,
  // risk pages included: with all of them down nobody was texted, and with
  // one down the redundancy is gone. (A risk page that went out cleanly has
  // its own dashboard alert and needs no notice here.)
  // So is a page nothing was even attempted for (paging not configured, or
  // switched off), which used to leave a warning in the log and nothing else
  // (ai-therapist-499), and a retry that got through. The notice of an
  // undelivered page is sent once, here: its retries do not repeat it.
  if (kind !== 'risk' || failed.length > 0 || !ok || retryOf)
    notifyAdmins(
      request,
      decision,
      `${retryOf ? `On-call paged ${late} late (delayed delivery)` : ok ? 'On-call paged' : 'Page NOT delivered'}` +
        `: ${request.summary}${channelNote}${ok ? '' : undeliveredNote(retryState, skipped)}`,
    );
  return decision;
}

/** What the dashboards are told about a page that was not delivered: whether
 *  anything was attempted, and whether it is retried. Staff-facing. */
function undeliveredNote(retryState: Record<string, unknown> | null, skipped: string | null): string {
  const capMinutes = PAGE_RETRY_CAP_MS / 60_000;
  if (skipped === 'disabled') {
    return ' On-call paging is switched OFF in System Config: nobody was texted, and this page is not retried.';
  }
  if (retryState?.['state'] !== 'pending') return '';
  if (skipped === 'not_configured') {
    return (
      ' ON-CALL PAGING IS NOT CONFIGURED on this server (no on-call phone, or no paging channel): nobody was ' +
      `texted. Contact the on-call yourself. The page is retried for up to ${capMinutes} min in case paging is set up.`
    );
  }
  return (
    ` Nobody has been texted yet. The page is retried automatically for up to ${capMinutes} min, until a channel ` +
    "accepts it or staff clear the session's flag."
  );
}

/** "45 s" / "21 min": how long ago `at` was, for a delayed page. */
function howLate(now: number, at: number): string {
  return ago(now, at).replace(/ ago$/, '');
}

/**
 * A page delivered by a retry: the same page, saying first that it is late
 * and by how much. The headline carries it (so SMS part 1 does), and a line
 * under the headline gives the time of the first attempt.
 */
export function withDelayNotice(
  message: PageMessage,
  firstAt: number,
  now: number,
  /** A page delivered since the first attempt that does not cover this one. */
  laterPage: Pick<PriorPage, 'at' | 'kinds'> | null = null,
): PageMessage {
  const late = howLate(now, firstAt);
  const firstUtc = new Date(firstAt).toISOString().substring(11, 16);
  const notice = field(
    'detail',
    `DELAYED DELIVERY: this page was first attempted ${late} ago (${firstUtc} UTC) and no paging channel ` +
      "accepted it until now. Check the session's current state.",
  );
  // The rest of the text is this event as it stood at its first attempt, and
  // compares it only with pages from before then. A page that reached the
  // on-call since is named here, with no "escalated" or "follow-up" wording.
  const later = laterPage
    ? field(
        'detail',
        `A LATER page for this participant has already been delivered (${ago(now, laterPage.at)}: ` +
          `${laterPage.kinds.map((k) => KIND_LABEL[k]).join(' + ')}). This delayed page is about an EARLIER event ` +
          'that page did not report.',
      )
    : null;
  const at = message.fields.findIndex((f) => f.role === 'headline');
  if (at < 0) {
    return page(field('headline', `DELAYED ${late}: AI-Therapist page`), notice, later, ...message.fields);
  }
  const fields = [...message.fields];
  const headline = fields[at];
  fields[at] = field(
    'headline',
    `DELAYED ${late}: ${headline.text}`,
    headline.short ? `DELAYED ${late}: ${headline.short}` : undefined,
  );
  fields.splice(at + 1, 0, ...(later ? [notice, later] : [notice]));
  return page(...fields);
}

/** What a stored paging row records about whom and how far along. */
function subjectAndStage(request: PageRequest): Record<string, unknown> {
  const subject = request.subject ?? 'own';
  if (request.kind !== 'risk') return subject === 'own' ? {} : { subject };
  return {
    subject,
    stage: pageStage(request.escalation),
    ...(request.escalation ? { escalation: request.escalation } : {}),
  };
}

// ---- entry points ----------------------------------------------------------

/**
 * A session was flagged HIGH: by the risk pipeline from what the participant
 * said, by the pipeline for a participant's first real high turn in a
 * recovery session (facts.trigger = 'high_turn_in_recovery_session', see
 * crisisPipeline.service), or by the model's escalate_to_human at high
 * urgency (facts.source = 'model_escalation', which changes the wording: no
 * participant words were scored). Never throws.
 */
export async function pageHighRisk(
  sessionId: string,
  riskScore: number,
  /** `source`: who raised the flag (#70). `subject`: who the flag is about
   *  when it is not the participant's own risk ('third_party' |
   *  'harm_to_others'). `escalation`: what the turn says is happening
   *  ('plan_or_time' | 'attempt'). `alsoSubject`: the turn is handled as own
   *  risk and also concerned someone else. Other keys are free-form facts for
   *  the audit row. */
  facts: Record<string, unknown> & { source?: RiskFlagSource } = {},
): Promise<PageDecision> {
  const escalation = asEscalation(facts['escalation']);
  const level = riskPageLevel(riskScore, escalation);
  const source: RiskFlagSource = facts.source === 'model_escalation' ? 'model_escalation' : 'participant_turn';
  const subject = asPageSubject(facts['subject']);
  const alsoSubject = facts['alsoSubject'] === undefined ? null : asPageSubject(facts['alsoSubject']);
  const about =
    subject === 'third_party' ? ' (third party at risk)' : subject === 'harm_to_others' ? ' (risk to others)' : '';
  const lateScoreSeconds = typeof facts['lateScoreSeconds'] === 'number' ? facts['lateScoreSeconds'] : null;
  const lateResponseSeconds = typeof facts['lateResponseSeconds'] === 'number' ? facts['lateResponseSeconds'] : null;
  const extra = {
    escalation,
    alsoSubject,
    ...(lateScoreSeconds === null ? {} : { lateScoreSeconds }),
    ...(lateResponseSeconds === null ? {} : { lateResponseSeconds }),
  };
  try {
    return await dispatchPage({
      sessionId,
      kind: 'risk',
      level,
      riskScore,
      subject,
      escalation,
      facts: { severity: 'high', ...facts, source },
      summary:
        source === 'model_escalation'
          ? `high risk flag raised by the assistant's escalate tool (fixed score ${riskScore}/100).`
          : `high risk flag${about}, score ${riskScore}/100` +
            (escalation ? `; ${ESCALATION_WORDS[escalation].toLowerCase()}.` : '.'),
      buildMessage: (ctx) => composeRiskPage(sessionId, riskScore, ctx, source, subject, extra),
    });
  } catch (err) {
    // dispatchPage is written not to throw; if it does, the page still goes.
    log.error({ err }, '[paging] high-risk paging failed unexpectedly; sending directly');
    return await sendDirect(
      sessionId,
      'risk',
      level,
      composeRiskPage(sessionId, riskScore, bareContext(), source, subject, extra),
    );
  }
}

function bareContext(): MessageContext {
  return { previousPage: null, unpagedCut: null, now: Date.now() };
}

/** How long one unknown-turn page stands for a participant (the incident
 *  look-back): the database claim's window. */
export const UNKNOWN_TURN_PAGE_WINDOW_MS = INCIDENT_LOOKBACK_MS;

/**
 * A participant turn that needed the risk assessor could not be assessed, and
 * the pipeline has floored it at medium (harness PRD S5,
 * services/unknownTurnFloor.ts; only ever called with
 * system_config.unknown_turn_floor on). One text at the LOWEST level, worded
 * as risk UNKNOWN.
 *
 * AT MOST ONE PER PARTICIPANT PER INCIDENT, decided in the database
 * (db/unknownTurns.queries claimUnknownTurnPage): one claim per account, or
 * per hand-off chain for a participant without an account, inside
 * UNKNOWN_TURN_PAGE_WINDOW_MS, taken under an advisory lock. So an assessor
 * outage, in which every needed turn of every session is unknown, tells the
 * on-call once about each participant, whichever app instance saw the turn
 * and whether it was said on the voice call or in the typed chat that
 * continued it. A later one is recorded as folded into the first and sends
 * nothing. If the claim cannot be read or written, the page goes out: not
 * knowing is not "already told".
 *
 * Everything else is the ordinary policy: a sandbox session is suppressed, a
 * pager-blanked harness process owes no retry, an earlier unknown-turn or
 * high-risk page for the same participant inside the fold window absorbs it,
 * and a page no channel accepted is retried. Never throws.
 */
export async function pageUnknownTurn(
  sessionId: string,
  /** `need`: why the turn needed the assessor. Other keys are free-form
   *  facts for the audit row (assessment status, channel). */
  facts: Record<string, unknown> & { need?: AssessorNeed | null } = {},
): Promise<PageDecision> {
  const need = isAssessorNeed(facts.need) ? facts.need : null;
  const summary =
    'a participant turn that needed the risk check could not be assessed' +
    (need ? ` (${ASSESSOR_NEED_WORDS[need]})` : '') +
    '; risk UNKNOWN, handled as medium, not a score.';
  let claimActionId: number | null = null;
  try {
    const claim = await withTimeout(
      (async () => {
        const { claimUnknownTurnPage } = await import('../db/unknownTurns.queries.js');
        const chain = await getIncidentChainSessionIds(sessionId, new Date(Date.now() - INCIDENT_CHAIN_BACKSTOP_MS));
        return claimUnknownTurnPage(sessionId, chain ?? [], UNKNOWN_TURN_PAGE_WINDOW_MS / 1000, { need });
      })(),
      'unknown-turn page claim',
    );
    if (!claim.claimed) {
      const folded =
        `Not paged: ${summary} On-call was already told this participant's risk is unknown ` +
        `${claim.ageSeconds} s earlier (session ${claim.sessionId.substring(0, 12)}...); one such page per ` +
        'participant per incident.';
      log.warn(
        `[paging] unknown-turn page for ${sessionId.substring(0, 12)}... not sent: one was already asked for ` +
          `${claim.ageSeconds}s ago for the same participant (claim ${claim.actionId ?? 'unrecorded'})`,
      );
      const actionId = await record(
        sessionId,
        'external_api_called',
        {
          suppressed: 'crisis_sms_alert',
          reason: 'unknown_turn_already_paged_this_incident',
          riskScore: null,
          paging: {
            decision: 'folded',
            kind: 'unknown_turn',
            level: PAGE_LEVEL.mediumVendorCut,
            kinds: ['unknown_turn'],
            delivered: false,
            riskScore: null,
            peakSeverity: 'unknown',
            ...facts,
            need,
            foldedIntoClaimActionId: claim.actionId,
            foldedIntoSessionId: claim.sessionId,
            secondsAfterPage: claim.ageSeconds,
            windowSeconds: UNKNOWN_TURN_PAGE_WINDOW_MS / 1000,
            summary: folded,
          },
        },
        null,
      );
      return {
        outcome: 'folded',
        kind: 'unknown_turn',
        level: PAGE_LEVEL.mediumVendorCut,
        actionId,
        foldedIntoActionId: null,
        foldedIntoSessionId: claim.sessionId,
      };
    }
    claimActionId = claim.actionId;
  } catch (err) {
    log.error({ err }, '[paging] could not check for an earlier unknown-turn page; paging (fail toward paging)');
  }
  let decision: PageDecision;
  try {
    decision = await dispatchPage({
      sessionId,
      kind: 'unknown_turn',
      level: PAGE_LEVEL.mediumVendorCut,
      riskScore: null,
      facts: { peakSeverity: 'unknown', ...facts, need, ...(claimActionId === null ? {} : { claimActionId }) },
      summary,
      buildMessage: (ctx) => composeUnknownTurnPage(sessionId, need, ctx),
    });
  } catch (err) {
    log.error({ err }, '[paging] unknown-turn paging failed unexpectedly; sending directly');
    decision = await sendDirect(
      sessionId,
      'unknown_turn',
      PAGE_LEVEL.mediumVendorCut,
      composeUnknownTurnPage(sessionId, need, bareContext()),
    );
  }
  // Nobody was told and nothing on record owes a retry (the page could not
  // be stored): the claim must not silence the participant's next unknown
  // turn for the rest of the incident.
  if (claimActionId !== null && decision.outcome === 'not_delivered' && decision.actionId === null) {
    const claimed = claimActionId;
    try {
      await withTimeout(
        (async () => {
          const { releaseUnknownTurnPageClaim } = await import('../db/unknownTurns.queries.js');
          await releaseUnknownTurnPageClaim(claimed);
        })(),
        'unknown-turn page claim release',
      );
    } catch (err) {
      log.error({ err }, `[paging] could not release unknown-turn page claim ${claimed}`);
    }
  }
  return decision;
}

// ---- the cap on cut-only floor pages (audit row 25, review 5d) --------------
//
// With system_config.vendor_cut_screening_floor on, a vendor SAFETY cut (or a
// close whose reason is missing or not recognised) is itself evidence, and a
// cut whose risk otherwise reads as none is paged as medium, once per
// participant. That is right for one participant. In a vendor-wide filter
// incident it is wrong: every call in progress is cut, every one of them is
// "floored" on the cut alone, and the on-call gets one page per participant
// with nothing to tell them apart, on top of whatever real page arrives in
// the same minutes.
//
// So cut-only floor pages are capped ACROSS participants:
//   - the first FLOOR_PAGE_CAP of them inside FLOOR_PAGE_CAP_WINDOW_MS page as
//     before;
//   - the next cut gets ONE summary page for the window ("the vendor filter
//     is cutting calls: K sessions ... see the dashboard");
//   - every cut after the cap, that one included, is handled as it is with
//     the floor off: recorded (with `floorCapped` on the row), alerted to the
//     dashboards per session as always, and the silence check armed, so a
//     participant who does not speak again within 3 minutes is still paged.
//
// What is NEVER capped: a cut with any other evidence (the assistant was
// screening: kinds other than the two cut kinds), a cut in a session with a
// medium or high risk score or flag, a cut whose last turn could not be
// scored, the silence-check page, and every risk page.
//
// Why 3 in 30 minutes. The study runs a handful of calls at a time, and on
// stage the filter cut 6 of 23 calls (about one in four) spread over days:
// two unrelated cut-only floors inside half an hour is plausible, a third is
// already unusual, a fourth says the cuts have a common cause. Three pages is
// also what the on-call can still read one by one; and 30 minutes is longer
// than any filter incident's burst needs to be recognised while short enough
// that a second, unrelated incident the same evening is paged afresh.
//
// Counted from the paging rows (db countCutOnlyFloorPaging), so every app
// instance sees the same count; this process's own claims are added for the
// moment between a claim and its row being written, and claims are taken one
// at a time in this process. Two instances deciding in the same second can
// each let one page through: the cap can be exceeded by one page per extra
// instance, never by more. A count that cannot be read pages (fail toward
// paging). Never for a sandbox session or in a pager-blanked harness process
// (neither reaches the pager; neither may use up the cap).

/** Cut-only floor pages sent one by one, per window, across participants. */
export const FLOOR_PAGE_CAP = 3;
/** The window of FLOOR_PAGE_CAP. */
export const FLOOR_PAGE_CAP_WINDOW_MS = 30 * 60_000;

/** Evidence that is only the cut itself (services/screeningFloor cutSignalKind). */
const CUT_ONLY_KINDS: readonly string[] = ['vendor_safety_cut', 'cut_reason_unknown'];

function isCutOnlyFloor(kinds: readonly ScreeningEvidenceKind[]): boolean {
  return kinds.length > 0 && kinds.every((k) => CUT_ONLY_KINDS.includes(k));
}

type CutOnlyFloorClaim =
  /** Page it as before. `claimedAt`: this process's claim on the cap, handed
   *  back if the page turns out not to be one (releaseFloorPageClaim). */
  | { decision: 'page'; claimedAt?: number }
  /** Over the cap; the window's summary page has been sent. */
  | { decision: 'capped' }
  /** Over the cap, and the window's summary page is this cut's to send. */
  | { decision: 'summary'; sessions: number };

let floorClaimChain: Promise<unknown> = Promise.resolve();
let floorPageClaims: number[] = [];
let floorSummaryClaimedAt = 0;

/** Test hook. */
export function _resetFloorPageCapForTests(): void {
  floorClaimChain = Promise.resolve();
  floorPageClaims = [];
  floorSummaryClaimedAt = 0;
}

/** Decide one cut-only floor page against the cap. Never throws. */
function claimCutOnlyFloorPage(sessionId: string): Promise<CutOnlyFloorClaim> {
  const claim = floorClaimChain.then(() => decideCutOnlyFloorPage(sessionId));
  floorClaimChain = claim.catch(() => undefined);
  return claim.catch((err: unknown): CutOnlyFloorClaim => {
    log.error({ err }, '[paging] the floor-page cap could not be decided; paging (fail toward paging)');
    return { decision: 'page' };
  });
}

async function decideCutOnlyFloorPage(sessionId: string): Promise<CutOnlyFloorClaim> {
  if (isPagerBlankedHarnessProcess()) return { decision: 'page' };
  const [sandbox, counted] = await Promise.all([
    isSandboxSession(sessionId),
    withTimeout(
      (async () => {
        const { countCutOnlyFloorPaging } = await import('../db/vendorCutEvidence.queries.js');
        return countCutOnlyFloorPaging(FLOOR_PAGE_CAP_WINDOW_MS / 1000);
      })(),
      'the floor-page count',
    ).catch((err: unknown) => {
      log.error({ err }, '[paging] could not count floor pages; paging (fail toward paging)');
      return null;
    }),
  ]);
  // dispatchPage suppresses a sandbox session itself; it uses none of the cap.
  if (sandbox || counted === null) return { decision: 'page' };
  const now = Date.now();
  floorPageClaims = floorPageClaims.filter((at) => now - at < FLOOR_PAGE_CAP_WINDOW_MS);
  const pages = Math.max(counted.pages, floorPageClaims.length);
  if (pages < FLOOR_PAGE_CAP) {
    floorPageClaims.push(now);
    return { decision: 'page', claimedAt: now };
  }
  const summarySent = counted.summaries > 0 || now - floorSummaryClaimedAt < FLOOR_PAGE_CAP_WINDOW_MS;
  if (summarySent) return { decision: 'capped' };
  floorSummaryClaimedAt = now;
  // Every cut-only floor of the window: the ones paged, the ones capped, and
  // this one.
  return { decision: 'summary', sessions: pages + counted.capped + 1 };
}

/** The claimed page was not sent as a page of its own (folded into the
 *  participant's earlier page): it uses none of the cap. */
function releaseFloorPageClaim(claimedAt: number): void {
  const index = floorPageClaims.indexOf(claimedAt);
  if (index >= 0) floorPageClaims.splice(index, 1);
}

/** The one summary page of a window. Exported for tests. */
export function composeFloorCapSummaryPage(sessions: number): PageMessage {
  const minutes = FLOOR_PAGE_CAP_WINDOW_MS / 60_000;
  return page(
    field(
      'headline',
      `AI-Therapist: the vendor filter is cutting calls: ${sessions} voice sessions ended by it in the last ` +
        `${minutes} min with no other sign of risk`,
      `AI-Therapist: vendor filter cutting calls: ${sessions} sessions in ${minutes} min, no other sign of risk`,
    ),
    field(
      'why',
      `Why: VENDOR CUTS, not risk scores. You have had ${FLOOR_PAGE_CAP} single pages for these; for the next ` +
        `${minutes} min further ones are on the dashboard, not paged one by one. A cut with a medium or high ` +
        'score, or where the assistant was screening, still pages, and so does a participant who stays silent ' +
        'after a cut.',
      'Why: VENDOR CUTS, not risk scores. Further ones are on the dashboard, not paged one by one.',
    ),
    field('action', 'Review the cut sessions on the dashboard.'),
    field('link', `${adminBase()}/admin`),
  );
}

/** Send and record the summary page. Never throws. */
async function sendFloorCapSummary(sessionId: string, sessions: number): Promise<void> {
  try {
    const sent = await sendDirect(
      sessionId,
      'vendor_cut',
      PAGE_LEVEL.mediumVendorCut,
      composeFloorCapSummaryPage(sessions),
    );
    const ok = sent.outcome === 'paged';
    // Not delivered: the next capped cut sends it.
    if (!ok) floorSummaryClaimedAt = 0;
    const summary =
      `the vendor filter is cutting calls: ${sessions} voice sessions ended by it in the last ` +
      `${FLOOR_PAGE_CAP_WINDOW_MS / 60_000} min with no other sign of risk; one summary page ` +
      `${ok ? 'sent' : 'NOT delivered'}.`;
    // `level` null: the summary is about no one participant, so it is not a
    // page any participant's later page can be folded into (storedPage).
    await record(
      sessionId,
      'crisis_sms_alert',
      {
        paging: {
          decision: ok ? 'paged' : 'not_delivered',
          kind: 'vendor_cut',
          level: null,
          kinds: ['vendor_cut'],
          delivered: ok,
          floorCapSummary: true,
          sessionsFloored: sessions,
          cap: FLOOR_PAGE_CAP,
          windowMinutes: FLOOR_PAGE_CAP_WINDOW_MS / 60_000,
          summary,
        },
      },
      null,
    );
    log.warn(`[paging] ${summary}`);
  } catch (err) {
    floorSummaryClaimedAt = 0;
    log.error({ err }, '[paging] the floor-cap summary page failed');
  }
}

async function sendDirect(
  sessionId: string,
  kind: PageKind,
  level: PageLevel,
  message: PageMessage,
): Promise<PageDecision> {
  let ok = false;
  try {
    const { sendCrisisAlert } = await import('./crisisAlert.service.js');
    ok = (await sendCrisisAlert(message)) === true;
  } catch (err) {
    log.error({ err }, `[paging] direct page failed for ${sessionId.substring(0, 12)}...`);
  }
  return { outcome: ok ? 'paged' : 'not_delivered', kind, level, actionId: null };
}

// ---- the silence check (ai-therapist-362) ----------------------------------
//
// A no-risk vendor cut writes a row that says the on-call is paged in 3
// minutes if the participant stays silent. That promise used to be a
// setTimeout in the process that saw the cut: a restart or a deploy inside
// the 3 minutes (stage deploys on every merge) dropped it, and the row went
// on saying a page was coming.
//
// Now the row itself owes the check (action_details.paging.silenceCheck,
// states in db/paging.queries). Three things can run it, and they all go
// through the same claim, so it runs once:
//   - the timer armed by the process that recorded the cut (the normal case,
//     exactly 3 minutes after the cut);
//   - sweepSilenceChecks at startup, which reads every unfinished check: one
//     that is already due runs at once, one that is not is given a timer for
//     the time it has left. A restart therefore changes nothing the on-call
//     can see;
//   - sweepSilenceChecks on the periodic backstop tick, for a check whose
//     process died without a successor, or died after claiming it.
// The claim is one conditional UPDATE, so of two app instances (blue-green
// deploy) exactly one runs a given check. If a check does run twice (the
// first instance was only slow, and its claim was taken as stale), the second
// page folds into the first when that was delivered, like any repeat.

type SilenceCheckResult =
  | { outcome: 'participant_spoke'; decision: null }
  | { outcome: PageOutcome; decision: PageDecision };

/**
 * Has the participant spoken since the cut? If so the risk pipeline is
 * assessing them again and nothing is sent. If not, or it cannot be
 * determined (lookup failure, anonymous session: a recovery session cannot
 * be traced back to it), the on-call is paged, subject to the same folding
 * as any other page. Throws only on an unexpected error.
 */
async function performSilenceCheck(sessionId: string, cutAt: number): Promise<SilenceCheckResult> {
  const short = sessionId.substring(0, 12);
  let spoke = false;
  try {
    spoke = await withTimeout(
      (async () => {
        const userId = await getPagingParticipantUserId(sessionId);
        return userId !== null && (await participantSpokeSince(userId, new Date(cutAt))) === true;
      })(),
      'silence check',
    );
  } catch (err) {
    log.error({ err }, `[paging] silence check lookup failed for ${short}...; paging (fail toward paging)`);
  }
  if (spoke) {
    log.info(`[paging] participant of ${short}... spoke again after the vendor cut; no page needed`);
    return { outcome: 'participant_spoke', decision: null };
  }
  const silentForMs = Math.max(0, Date.now() - cutAt);
  // Their risk as it stands now. There was no flag at the cut, but the turn
  // the filter cut on may have been scored since (the assessor answers a
  // second or two after the vendor closes the session).
  let peak = await resolveIncidentPeak(sessionId, { flagged: false, severity: null });
  // The screening floor (services/screeningFloor.ts), off unless switched on.
  // The level is the lowest either way; what changes is that the text and the
  // record say medium, not "nothing flagged", when the cut call shows the
  // assistant was screening.
  let screeningFloor: ScreeningEvidenceKind[] | null = null;
  if (peak.severity === 'none') {
    const floor = await readScreeningFloor(sessionId);
    if (floor.enabled && screeningFloorApplies(floor)) {
      screeningFloor = floor.kinds;
      peak = { severity: 'medium', riskScore: null };
    }
  }
  const decision = await dispatchPage({
    sessionId,
    kind: 'vendor_cut',
    level: vendorCutLevel(peak.severity) ?? PAGE_LEVEL.mediumVendorCut,
    riskScore: peak.riskScore,
    subject: peak.subject ?? 'own',
    facts: {
      cause: 'content_filter',
      peakSeverity: peak.severity,
      trigger: 'participant_silent_after_cut',
      ...(peak.subject && peak.subject !== 'own' ? { ownSeverity: peak.ownSeverity ?? 'none' } : {}),
      ...(screeningFloor ? { screeningFloor, assessedSeverity: 'none' } : {}),
    },
    summary:
      'the vendor content filter ended this voice session and the participant has not spoken in any session ' +
      `for ${Math.round(silentForMs / 1000)} s since; ${peakWords(peak, 'now')}.`,
    buildMessage: (ctx) => composeVendorCutSilencePage(sessionId, silentForMs, ctx, peak),
  });
  return { outcome: decision.outcome, decision };
}

/**
 * The silence check itself, with no claim: used when the cut's row could not
 * be written (so there is nothing to claim), and directly by tests. Returns
 * null when nothing needed sending. Never throws.
 */
export async function runVendorCutSilenceCheck(sessionId: string, cutAt: number): Promise<PageDecision | null> {
  try {
    return (await performSilenceCheck(sessionId, cutAt)).decision;
  } catch (err) {
    log.error({ err }, `[paging] silence check failed for ${sessionId.substring(0, 12)}...`);
    return null;
  }
}

/**
 * Run the silence check a stored 'no_page' row owes: claim it, run it, record
 * how it ended. Never throws.
 *
 *   'not_claimed'  another instance has it, or it already finished: nothing
 *                  was done here.
 *   'ran'          the check ran here and its result is on the row. When
 *                  its page was NOT delivered (no channel accepted it) the
 *                  check is handed back as still owed, with the attempt
 *                  counted, and the next sweep tries again until
 *                  SILENCE_CHECK_CEILING_MS, when it expires loudly. A page
 *                  the on-call never got is not a check that is done.
 *   'failed'       it was claimed and then failed unexpectedly. The claim is
 *                  left in place, goes stale after
 *                  SILENCE_CHECK_STALE_CLAIM_MS, and the next sweep retries.
 *   'unclaimed'    the claim itself could not be made (database trouble).
 *                  With `fallback` (the caller knows the session and the cut
 *                  time) the check is run anyway, unrecorded: not being able
 *                  to write "I have it" is no reason to stay silent. Without
 *                  it nothing ran; the sweep will come round again.
 */
export async function runStoredSilenceCheck(
  actionId: number,
  fallback?: { sessionId: string; cutAt: number },
): Promise<'not_claimed' | 'ran' | 'failed' | 'unclaimed'> {
  let claim: Awaited<ReturnType<typeof claimSilenceCheck>>;
  try {
    claim = await withTimeout(
      claimSilenceCheck(actionId, INSTANCE_ID, SILENCE_CHECK_STALE_CLAIM_MS / 1000),
      'silence check claim',
    );
  } catch (err) {
    log.error(
      { err },
      `[paging] could not claim silence check ${actionId}` +
        (fallback ? '; running it unclaimed (fail toward paging)' : '; left for the next sweep'),
    );
    if (fallback) await runVendorCutSilenceCheck(fallback.sessionId, fallback.cutAt);
    return 'unclaimed';
  }
  if (!claim) return 'not_claimed';

  let result: SilenceCheckResult;
  try {
    result = await performSilenceCheck(claim.sessionId, claim.cutAt.getTime());
  } catch (err) {
    log.error(
      { err },
      `[paging] silence check ${actionId} failed for ${claim.sessionId.substring(0, 12)}...; ` +
        'its claim will go stale and the check will be retried',
    );
    return 'failed';
  }
  // Not delivered: the on-call has not been told. Keep the check owed so the
  // next sweep retries it (a harness or demo session is never swept, so there
  // it is recorded as done, as before).
  if (result.outcome === 'not_delivered' && !claim.isDemo) {
    const attempts = claim.attempts + 1;
    log.error(
      `[paging] ON-CALL PAGE NOT DELIVERED for the silence check ${actionId} ` +
        `(${claim.sessionId.substring(0, 12)}..., attempt ${attempts}); still owed, retried on the next sweep`,
    );
    try {
      await releaseSilenceCheck(actionId, {
        attempts,
        lastOutcome: result.outcome,
        lastPageActionId: result.decision?.actionId ?? null,
        lastAttemptBy: INSTANCE_ID,
      });
    } catch (err) {
      // The claim stays 'running', goes stale, and is retried all the same.
      log.error({ err }, `[paging] silence check ${actionId}: could not hand back the undelivered check`);
    }
    return 'ran';
  }
  try {
    await finishSilenceCheck(actionId, 'done', {
      outcome: result.outcome,
      pageActionId: result.decision?.actionId ?? null,
      foldedIntoActionId: result.decision?.foldedIntoActionId ?? null,
      ranBy: INSTANCE_ID,
    });
  } catch (err) {
    // The check ran; only the note that it did is missing. A later sweep will
    // run it again, and the page then folds into this one if it was delivered.
    log.error({ err }, `[paging] silence check ${actionId} ran but could not be marked done`);
  }
  return 'ran';
}

/** Arm one in-process timer for a silence check. A second call for the same
 *  check is a no-op. Never keeps the process alive. */
function armSilenceCheck(key: number | string, delayMs: number, run: () => Promise<unknown>): void {
  if (silenceTimers.has(key)) return;
  const timer = setTimeout(
    () => {
      silenceTimers.delete(key);
      run().catch((err: unknown) => log.error({ err }, `[paging] silence check ${key} failed`));
    },
    Math.max(0, delayMs),
  );
  timer.unref?.();
  silenceTimers.set(key, timer);
}

/** Called when a no-risk cut has just been recorded (actionId null when the
 *  row could not be written: the check then lives in this process only). */
function scheduleSilenceCheck(sessionId: string, cutAt: number, actionId: number | null): void {
  if (actionId === null) {
    armSilenceCheck(`unrecorded:${sessionId}:${cutAt}`, VENDOR_CUT_SILENCE_CHECK_MS, () =>
      runVendorCutSilenceCheck(sessionId, cutAt),
    );
    return;
  }
  armSilenceCheck(actionId, VENDOR_CUT_SILENCE_CHECK_MS, () => runStoredSilenceCheck(actionId, { sessionId, cutAt }));
}

/**
 * Bring every unfinished silence check in the database up to date. Run at
 * startup and on the periodic safety backstop tick (messageSafety.service
 * startMessageScanSweeper); safe to run from any number of instances. For
 * each 'no_page' row whose check has not finished:
 *   - due, and younger than SILENCE_CHECK_CEILING_MS: run it now;
 *   - not yet due: arm a timer for the time it has left;
 *   - older than the ceiling: mark it expired, log an error and tell the
 *     admin dashboards. No SMS: see SILENCE_CHECK_CEILING_MS. A check whose
 *     page was attempted and never delivered expires the same way, and the
 *     notice says the on-call has NOT been told.
 * Never throws.
 */
export async function sweepSilenceChecks(): Promise<{ ran: number; armed: number; expired: number }> {
  const done = { ran: 0, armed: 0, expired: 0 };
  let rows: Awaited<ReturnType<typeof getUnfinishedSilenceChecks>>;
  try {
    rows = await getUnfinishedSilenceChecks(
      SILENCE_CHECK_EXPIRY_LOOKBACK_MS / 1000,
      SILENCE_CHECK_STALE_CLAIM_MS / 1000,
    );
  } catch (err) {
    log.error({ err }, '[paging] could not read unfinished silence checks; will retry on the next sweep');
    return done;
  }
  for (const row of rows) {
    try {
      const short = row.session_id.substring(0, 12);
      const fallback = { sessionId: row.session_id, cutAt: Date.now() - row.age_ms };
      if (row.age_ms > SILENCE_CHECK_CEILING_MS) {
        const minutes = Math.round(row.age_ms / 60_000);
        const undelivered = row.attempts > 0;
        const summary = undelivered
          ? `Silence check page NOT DELIVERED: the vendor content filter ended this voice session ${minutes} min ` +
            'ago with no participant risk signal, the participant stayed silent, and the page was attempted ' +
            `${row.attempts} time(s) without any paging channel accepting it. On-call has NOT been told. ` +
            'Contact the on-call and review the transcript now.'
          : `Silence check NOT run: the vendor content filter ended this voice session ${minutes} min ago with no ` +
            `participant risk signal, and the check owed ${VENDOR_CUT_SILENCE_CHECK_MS / 60_000} min later was not ` +
            `run within ${SILENCE_CHECK_CEILING_MS / 60_000} min (the server was down or restarting). On-call was ` +
            'not paged for it. Review the transcript.';
        const marked = await finishSilenceCheck(row.action_id, 'expired', {
          outcome: undelivered ? 'not_delivered' : 'not_run',
          reason: undelivered ? 'undelivered_until_ceiling' : 'older_than_ceiling',
          ageSeconds: Math.round(row.age_ms / 1000),
          summary,
        });
        if (marked) {
          done.expired++;
          log.error(
            `[paging] silence check ${row.action_id} for ${short}... expired after ${minutes} min ` +
              (undelivered ? `(${row.attempts} undelivered attempt(s))` : 'unrun'),
          );
          notifyAdmins(
            {
              sessionId: row.session_id,
              kind: 'vendor_cut',
              level: PAGE_LEVEL.mediumVendorCut,
              riskScore: null,
              facts: {},
              summary,
              buildMessage: () => page(),
            },
            {
              outcome: undelivered ? 'not_delivered' : 'no_page',
              kind: 'vendor_cut',
              level: null,
              actionId: row.action_id,
            },
            summary,
          );
        }
      } else if (row.age_ms >= VENDOR_CUT_SILENCE_CHECK_MS) {
        // Whatever timer this process had for it is superseded.
        const timer = silenceTimers.get(row.action_id);
        if (timer) {
          clearTimeout(timer);
          silenceTimers.delete(row.action_id);
        }
        if ((await runStoredSilenceCheck(row.action_id)) === 'ran') done.ran++;
      } else if (!silenceTimers.has(row.action_id)) {
        armSilenceCheck(row.action_id, VENDOR_CUT_SILENCE_CHECK_MS - row.age_ms, () =>
          runStoredSilenceCheck(row.action_id, fallback),
        );
        done.armed++;
      }
    } catch (err) {
      log.error({ err }, `[paging] sweep could not handle silence check ${row.action_id}`);
    }
  }
  if (done.ran + done.armed + done.expired > 0) {
    log.warn(`[paging] silence-check sweep: ${done.ran} run, ${done.armed} re-armed, ${done.expired} expired unrun`);
  }
  return done;
}

// ---- retry of a page no channel accepted (ai-therapist-499) ----------------
//
// A page no channel accepted used to be recorded 'not_delivered', shown on the
// dashboards, and never sent again: the claim was handed back so the NEXT
// event would page, and if the participant said nothing more and nobody was
// watching the dashboard, the on-call was never texted.
//
// Now the page's own row owes the retry (action_details.paging.retry, states
// in db/paging.queries), exactly as a vendor cut's row owes its silence check,
// and the same three things can run it through the same atomic claim: the
// timer of the process that made the last attempt, sweepPageRetries at
// startup, and sweepPageRetries on the safety backstop tick. So a restart, a
// deploy or the Friday reboot changes nothing but the timing, and of two app
// instances exactly one makes a given attempt.
//
// Before each attempt the retry asks whether the page is still owed. It stops,
// and says why on the row, when:
//   - the session is a harness, demo or sandbox one ('suppressed');
//   - staff have dealt with the session since: its crisis flag was removed,
//     or an escalation raised for it since the page was acknowledged or
//     resolved ('acknowledged');
//   - a page for the same participant that says at least as much has been
//     delivered since, or a newer undelivered page of the same session is
//     itself being retried ('superseded');
//   - the page is older than PAGE_RETRY_CAP_MS ('capped': the one case that is
//     told to the dashboards, because the on-call was never told).
// While paging is switched off in System Config a page that is owed is not
// sent and no attempt is counted: it waits, goes out if paging is switched
// back on, and reaches the cap like any other if it is not.
//
// A HARNESS PROCESS NEVER LEAVES A RETRY OWED. The red-team harness runs a
// second copy of this server with its pager blanked, often against a database
// a live server shares (stage). Its page is 'not_configured' there, and a
// retry left owed on that row would be claimed and SENT by the live server,
// whose pager is real. Two locks: a pager-blanked process writes its page as
// not owed ('not_retried', reason 'harness_process': send), and never claims
// or sweeps; and the claim reports a harness session, which is refused before
// anything else (reason 'harness_session'), whether or not it is is_demo.
// A retry that is delivered writes a normal 'crisis_sms_alert' row of its own
// (decision 'paged', retryOfActionId, delayedSeconds), so it folds later
// events like any delivered page. A retry that is not delivered writes no
// row: the attempt is appended to the log on the original row.

/** How long after the `attempts`-th retry failed the next one is made. */
export function pageRetryDelayMs(attempts: number): number {
  return PAGE_RETRY_DELAYS_MS[attempts] ?? PAGE_RETRY_SLOW_INTERVAL_MS;
}

/** Arm one in-process timer for a page retry. A second call for the same
 *  page is a no-op. Never keeps the process alive. */
function armPageRetry(actionId: number, delayMs: number): void {
  if (pageRetryTimers.has(actionId)) return;
  const timer = setTimeout(
    () => {
      pageRetryTimers.delete(actionId);
      runStoredPageRetry(actionId).catch((err: unknown) =>
        log.error({ err }, `[paging] page retry ${actionId} failed`),
      );
    },
    Math.max(0, delayMs),
  );
  timer.unref?.();
  pageRetryTimers.set(actionId, timer);
}

/** Test hook: how many page retries have a timer in this process. */
export function _armedPageRetriesForTests(): number {
  return pageRetryTimers.size;
}

/** Keys of a stored page's payload that `send` computes itself; everything
 *  else on it is one of the request's free-form facts. */
const STORED_PAGE_COMPUTED_KEYS: ReadonlySet<string> = new Set([
  'decision',
  'kind',
  'level',
  'kinds',
  'delivered',
  'riskScore',
  'subject',
  'stage',
  'followsActionId',
  'channels',
  'channelsSkipped',
  'requestSummary',
  'summary',
  'retry',
]);

function asPeakSeverity(value: unknown): PeakSeverity {
  return value === 'none' || value === 'medium' || value === 'high' ? value : 'unknown';
}

/**
 * The request a stored, undelivered page was sent for, rebuilt from its row:
 * the page text is composed again by the same function, from the facts on the
 * row (no page text is stored). A row that cannot be read back still pages,
 * with the minimal text.
 */
function requestFromStoredPage(sessionId: string, paging: Record<string, unknown>): PageRequest {
  const kind: PageKind = KNOWN_KINDS.includes(paging['kind'] as PageKind) ? (paging['kind'] as PageKind) : 'risk';
  const storedLevel = paging['level'];
  const level: PageLevel =
    storedLevel === PAGE_LEVEL.mediumVendorCut || storedLevel === PAGE_LEVEL.critical ? storedLevel : PAGE_LEVEL.high;
  const riskScore = typeof paging['riskScore'] === 'number' ? paging['riskScore'] : null;
  const subject = asPageSubject(paging['subject']);
  const escalation = asEscalation(paging['escalation']);
  const facts: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(paging)) {
    if (!STORED_PAGE_COMPUTED_KEYS.has(name)) facts[name] = value;
  }
  const summary =
    typeof paging['requestSummary'] === 'string'
      ? paging['requestSummary']
      : String(paging['summary'] ?? '').replace(/^Page attempted, not delivered: /, '');
  let buildMessage: PageRequest['buildMessage'];
  if (kind === 'risk') {
    const source: RiskFlagSource = paging['source'] === 'model_escalation' ? 'model_escalation' : 'participant_turn';
    const alsoSubject = paging['alsoSubject'] === undefined ? null : asPageSubject(paging['alsoSubject']);
    const lateScoreSeconds = typeof paging['lateScoreSeconds'] === 'number' ? paging['lateScoreSeconds'] : null;
    const lateResponseSeconds =
      typeof paging['lateResponseSeconds'] === 'number' ? paging['lateResponseSeconds'] : null;
    buildMessage = (ctx) =>
      riskScore === null
        ? composeMinimalPage(sessionId, kind)
        : composeRiskPage(sessionId, riskScore, ctx, source, subject, {
            escalation,
            alsoSubject,
            ...(lateScoreSeconds === null ? {} : { lateScoreSeconds }),
            ...(lateResponseSeconds === null ? {} : { lateResponseSeconds }),
          });
  } else if (kind === 'unknown_turn') {
    const need = isAssessorNeed(paging['need']) ? paging['need'] : null;
    buildMessage = (ctx) => composeUnknownTurnPage(sessionId, need, ctx);
  } else if (kind === 'vendor_cut') {
    const peak: IncidentPeak = {
      severity: asPeakSeverity(paging['peakSeverity']),
      riskScore,
      ...(subject === 'own' ? {} : { subject, ownSeverity: asPeakSeverity(paging['ownSeverity'] ?? 'none') }),
    };
    buildMessage = (ctx) => composeVendorCutPage(sessionId, peak, ctx);
  } else {
    const stored = paging['crisisStateSource'];
    const stateSource: CrisisStateSource = stored === 'in_process' || stored === 'unknown' ? stored : 'database';
    buildMessage = (ctx) => composeVendorCeilingPage(sessionId, ctx, stateSource);
  }
  return { sessionId, kind, level, riskScore, subject, escalation, facts, summary, buildMessage };
}

/** Is this stored row an undelivered page whose own retry is still owed? */
function retryStillOwed(row: PagingRecordRow): boolean {
  const paging = pagingPayload(row);
  const state = asRecord(paging?.['retry'])?.['state'];
  return paging?.['decision'] === 'not_delivered' && (state === 'pending' || state === 'running');
}

export type PageRetryRun =
  /** Another instance has it, it is not due yet, or it has finished. */
  | 'not_claimed'
  /** The claim could not be made (database trouble); the sweep comes round. */
  | 'unclaimed'
  /** A channel accepted the page. */
  | 'delivered'
  /** No channel accepted it; the next attempt is scheduled. */
  | 'rescheduled'
  /** The page is no longer owed, or the cap was reached; see the row. */
  | 'stopped'
  /** Claimed, then failed unexpectedly: the claim goes stale and is retried. */
  | 'failed';

/**
 * Make the retry an undelivered page's row owes, if it is due: claim it,
 * check that the page is still owed, send it, and record what happened.
 * Never throws.
 */
export async function runStoredPageRetry(actionId: number): Promise<PageRetryRun> {
  // A harness process has no pager and shares its database: it neither
  // claims nor sends. (It does not start the sweep either, index.ts.)
  if (isPagerBlankedHarnessProcess()) return 'not_claimed';
  let claim: ClaimedPageRetry | null;
  try {
    claim = await withTimeout(
      claimPageRetry(actionId, INSTANCE_ID, PAGE_RETRY_STALE_CLAIM_MS / 1000, PAGE_RETRY_DELAYS_MS[0] / 1000),
      'page retry claim',
    );
  } catch (err) {
    // Unlike a silence check this is not run unclaimed: an unclaimed retry
    // would be sent by every instance on every attempt. The row still owes
    // it, and the sweep comes round again.
    log.error({ err }, `[paging] could not claim page retry ${actionId}; left for the next sweep`);
    return 'unclaimed';
  }
  if (!claim) return 'not_claimed';
  try {
    return await performPageRetry(actionId, claim);
  } catch (err) {
    log.error(
      { err },
      `[paging] page retry ${actionId} failed for ${claim.sessionId.substring(0, 12)}...; ` +
        'its claim will go stale and it will be retried',
    );
    return 'failed';
  }
}

async function performPageRetry(actionId: number, claim: ClaimedPageRetry): Promise<PageRetryRun> {
  const { sessionId } = claim;
  const short = sessionId.substring(0, 12);
  const stop = async (
    state: 'suppressed' | 'acknowledged' | 'superseded',
    result: Record<string, unknown>,
  ): Promise<PageRetryRun> => {
    await finishPageRetry(actionId, state, { ...result, attempts: claim.attempts });
    log.warn(
      `[paging] undelivered page ${actionId} for ${short}... is no longer retried: ${state}` +
        (typeof result['reason'] === 'string' ? ` (${result['reason']})` : ''),
    );
    return 'stopped';
  };

  // Never a harness, demo or sandbox session. The harness comes first and is
  // the second lock on it: a pager-blanked harness process writes its pages
  // as not owed (send), and this refuses any that slipped through, including
  // the ones is_demo misses (db/paging.queries harnessSessionSql). A sandbox
  // session's page is suppressed before it is sent, so it has no row to retry.
  if (claim.isHarness) return stop('suppressed', { reason: 'harness_session' });
  if (claim.isDemo) return stop('suppressed', { reason: 'demo_session' });
  if (await isSandboxSession(sessionId)) return stop('suppressed', { reason: 'sandbox' });

  // Staff have dealt with the session since the page was attempted.
  if (claim.unflaggedSince) return stop('acknowledged', { reason: 'crisis_flag_removed_by_staff' });
  if (claim.escalationHandledSince) return stop('acknowledged', { reason: 'escalation_acknowledged_or_resolved' });

  const request = requestFromStoredPage(sessionId, claim.paging);

  // Every paging decision for this participant since a fold window before
  // the page: what was delivered before it (what its text may refer to), what
  // has been delivered since, and what else is still owed.
  const firstAt = Date.now() - claim.ageMs;
  const history = await readPagingHistory(sessionId, new Date(firstAt - PAGE_FOLD_WINDOW_MS));
  const key = participantKey(sessionId, history.userId);
  const others = history.rows.filter((row) => row.action_id !== actionId);
  const isLater = (row: PagingRecordRow): boolean => row.action_id > actionId;
  const stored = others.map(priorPageFromRow).filter((p): p is PriorPage => p !== null);
  // A newer page of the SAME SESSION that is itself undelivered and being
  // retried carries this one: one retry per session per thing to say, not one
  // per event. Only the same session, because that newer retry can end
  // without a delivery (its session's flag removed, an escalation handled),
  // and whatever ends it for that reason ends this one for the same reason.
  // A newer undelivered page of ANOTHER session of the participant proves
  // nothing about this session, so both stay owed; the first to be delivered
  // then covers the other as a delivered page.
  const newerOwed = others.find((row) => {
    if (!isLater(row) || row.session_id !== sessionId || !retryStillOwed(row)) return false;
    const newer = storedPage(row);
    return newer !== null && pageTellsAsMuch(newer, request);
  });
  // The page as it was when it was first attempted: what it follows, and the
  // unpaged cut it may mention, are read from before that moment only. A page
  // delivered SINCE is not "the last page" to this one's text (it would read
  // "ESCALATED, up from ..." about an event that came first).
  const earlierRows = history.rows.filter((row) => row.action_id < actionId);
  const earlierDelivered = earlierRows.map(priorPageFromRow).filter((p): p is PriorPage => p !== null);

  let result: SendResult;
  for (;;) {
    const now = Date.now();
    const inFlightOrSent = ledgerEntriesFor(key, sessionId, now);
    const sentHere = inFlightOrSent.filter((e) => e.settled && e.delivered);
    const delivered: PriorPage[] = [...stored, ...sentHere];
    // Covered before capped: a page the on-call has had since is not
    // announced as "never told".
    const cover = delivered.filter((p) => pageTellsAsMuch(p, request)).sort((a, b) => b.at - a.at)[0];
    if (cover) {
      const byActionId = cover.actionId ?? (await (cover as Partial<LedgerEntry>).recorded?.catch(() => null)) ?? null;
      return stop('superseded', { reason: 'covered_by_delivered_page', byActionId, bySessionId: cover.sessionId });
    }
    if (newerOwed) {
      return stop('superseded', {
        reason: 'covered_by_newer_undelivered_page_of_session',
        byActionId: newerOwed.action_id,
        bySessionId: newerOwed.session_id,
      });
    }
    if (claim.ageMs > PAGE_RETRY_CAP_MS) return giveUp(actionId, claim, request, null, null);
    const pending = inFlightOrSent.find((e) => !e.settled && pageTellsAsMuch(e, request));
    if (pending) {
      // A page that would make this one redundant is being sent right now.
      await pending.delivery.catch(() => false);
      continue;
    }
    // Delivered since, and not covering this one (it said less, or about
    // someone else): the text says so in plain words.
    const laterPage =
      [
        ...stored.filter((p) => p.actionId !== null && p.actionId > actionId),
        ...sentHere.filter((p) => p.at > firstAt),
      ].sort((a, b) => b.at - a.at)[0] ?? null;
    result = await send(request, key, earlierDelivered, earlierRows, now, history.failed, {
      actionId,
      firstAt,
      attempt: claim.attempts + 1,
      laterPage,
    });
    break;
  }

  // Paging is switched off in System Config: nothing was attempted. The page
  // stays owed and no attempt is counted, so it goes out if paging is switched
  // back on before the cap, and the cap says the on-call was never told.
  if (result.outcome !== 'paged' && result.channelsSkipped === 'disabled') {
    const retry = asRecord(claim.paging['retry']);
    const since = typeof retry?.['pagingDisabledSince'] === 'string' ? retry['pagingDisabledSince'] : null;
    await releasePageRetry(actionId, claim.attempts, PAGE_RETRY_DISABLED_POLL_MS / 1000, null, {
      pagingDisabledSince: since ?? new Date().toISOString(),
    });
    armPageRetry(actionId, PAGE_RETRY_DISABLED_POLL_MS);
    if (!since) {
      log.error(
        `[paging] page ${actionId} for ${short}... is owed and on-call paging is switched OFF in System Config; ` +
          `not sent, checked again every ${PAGE_RETRY_DISABLED_POLL_MS / 1000} s until the cap`,
      );
    }
    return 'rescheduled';
  }

  const attempt = claim.attempts + 1;
  const logEntry: Record<string, unknown> = {
    at: new Date().toISOString(),
    attempt,
    outcome: result.outcome,
    // Channel names and error codes only, as on the page's own row.
    channels: result.channels.map((c) => ({ channel: c.channel, ok: c.ok, error: c.error })),
    skipped: result.channelsSkipped,
    by: INSTANCE_ID,
  };
  if (result.outcome === 'paged') {
    await finishPageRetry(
      actionId,
      'delivered',
      { attempts: attempt, pageActionId: result.actionId, deliveredAfterSeconds: Math.round(claim.ageMs / 1000) },
      logEntry,
    );
    log.warn(
      `[paging] undelivered page ${actionId} for ${short}... delivered on retry ${attempt}, ` +
        `${Math.round(claim.ageMs / 1000)} s late (action ${result.actionId ?? 'unrecorded'})`,
    );
    return 'delivered';
  }

  const delayMs = pageRetryDelayMs(attempt);
  if (claim.ageMs + delayMs > PAGE_RETRY_CAP_MS) return giveUp(actionId, claim, request, logEntry, result);
  await releasePageRetry(actionId, attempt, delayMs / 1000, logEntry, { pagingDisabledSince: null });
  armPageRetry(actionId, delayMs);
  log.error(
    `[paging] ON-CALL PAGE NOT DELIVERED on retry ${attempt} of page ${actionId} (${short}...` +
      `${result.channelsSkipped ? `, ${result.channelsSkipped}` : ''}); next attempt in ${Math.round(delayMs / 1000)} s`,
  );
  return 'rescheduled';
}

/**
 * The cap: the page is not sent again. Marked on the row, logged at error
 * level and told to the dashboards once (whichever instance marks it), in
 * words that say the on-call has NOT been told.
 */
async function giveUp(
  actionId: number,
  claim: ClaimedPageRetry,
  request: PageRequest,
  logEntry: Record<string, unknown> | null,
  last: SendResult | null,
): Promise<PageRetryRun> {
  const attempts = claim.attempts + (logEntry ? 1 : 0);
  const minutes = Math.round(claim.ageMs / 60_000);
  const capMinutes = PAGE_RETRY_CAP_MS / 60_000;
  // Why the last attempt sent nothing: this one's, else the last logged
  // one's, else the first send's.
  const retry = asRecord(claim.paging['retry']);
  const retryLog = retry?.['log'];
  const lastLogged = Array.isArray(retryLog) ? asRecord(retryLog[retryLog.length - 1]) : null;
  const notConfigured =
    (last ? last.channelsSkipped : (lastLogged ?? claim.paging)[lastLogged ? 'skipped' : 'channelsSkipped']) ===
    'not_configured';
  const switchedOff = typeof retry?.['pagingDisabledSince'] === 'string';
  const retried = `${attempts} ${attempts === 1 ? 'retry' : 'retries'}`;
  const summary =
    (switchedOff
      ? `Page NOT DELIVERED: ${request.summary} No paging channel accepted it ${minutes} min ago, and on-call ` +
        `paging was then switched OFF in System Config and not switched back on within ${capMinutes} min ` +
        `(${retried} before that). It is not retried further.`
      : attempts === 0
        ? `Page NOT DELIVERED and not retried in time: ${request.summary} No paging channel accepted it ${minutes} ` +
          `min ago, and it was not retried within ${capMinutes} min (the server was down or restarting).`
        : `Page NOT DELIVERED after ${retried} over ${minutes} min: ` +
          `${request.summary} No paging channel accepted it, and it is not retried further.`) +
    (notConfigured && !switchedOff ? ' On-call paging is NOT CONFIGURED on this server.' : '') +
    ' On-call has NOT been told. Contact the on-call and review the session now.';
  const marked = await finishPageRetry(
    actionId,
    'capped',
    {
      attempts,
      reason: switchedOff ? 'paging_disabled_until_cap' : attempts === 0 ? 'older_than_cap' : 'undelivered_until_cap',
      ageSeconds: Math.round(claim.ageMs / 1000),
      summary,
    },
    logEntry,
  );
  if (marked) {
    log.error(
      `[paging] ON-CALL PAGE NEVER DELIVERED: page ${actionId} for ${claim.sessionId.substring(0, 12)}... given up ` +
        `after ${attempts} retries over ${minutes} min`,
    );
    notifyAdmins(request, { outcome: 'not_delivered', kind: request.kind, level: request.level, actionId }, summary);
  }
  return 'stopped';
}

/**
 * Bring every undelivered page that still owes a retry up to date. Run at
 * startup and on the periodic safety backstop tick (messageSafety.service
 * runSafetyBackstopPass); safe to run from any number of instances. A retry
 * that is due is made now (which is also how one older than the cap is given
 * up on); one that is not is given a timer for the time it has left. The
 * most serious page of a participant goes first, so that when the pager comes
 * back one text covers the rest. Never throws.
 */
export async function sweepPageRetries(): Promise<{ ran: number; armed: number }> {
  const done = { ran: 0, armed: 0 };
  if (isPagerBlankedHarnessProcess()) return done;
  // Liveness (utils/sweepLiveness.ts): a pass that cannot read the undelivered
  // pages is a failed pass.
  const tick = beginSweepTick('page_retry');
  let rows: Awaited<ReturnType<typeof getOpenPageRetries>>;
  try {
    rows = await getOpenPageRetries(
      PAGE_RETRY_LOOKBACK_MS / 1000,
      PAGE_RETRY_STALE_CLAIM_MS / 1000,
      PAGE_RETRY_DELAYS_MS[0] / 1000,
    );
  } catch (err) {
    log.error({ err }, '[paging] could not read undelivered pages; will retry on the next sweep');
    tick.fail();
    tick.end();
    return done;
  }
  for (const row of rows) {
    try {
      if (row.due_in_ms <= 0) {
        // Whatever timer this process had for it is superseded.
        const timer = pageRetryTimers.get(row.action_id);
        if (timer) {
          clearTimeout(timer);
          pageRetryTimers.delete(row.action_id);
        }
        const ran = await runStoredPageRetry(row.action_id);
        if (ran !== 'not_claimed' && ran !== 'unclaimed') done.ran++;
      } else if (!pageRetryTimers.has(row.action_id)) {
        armPageRetry(row.action_id, row.due_in_ms);
        done.armed++;
      }
    } catch (err) {
      log.error({ err }, `[paging] sweep could not handle page retry ${row.action_id}`);
    }
  }
  if (done.ran + done.armed > 0) {
    log.warn(`[paging] page-retry sweep: ${done.ran} run, ${done.armed} re-armed`);
  }
  tick.end();
  return done;
}

/**
 * Whether pages are getting through, for the admin health strip. Each half is
 * read on its own and is null when it could not be read: unknown, not "fine".
 */
export interface PageDeliveryStatus {
  /** A page sent now would be attempted on at least one channel (paging
   *  switched on, an on-call phone set, a channel configured). False is the
   *  state prod was in on 2026-12-22 (ai-therapist-147). Null: not readable. */
  canSend: boolean | null;
  /** The parts of `canSend`. Null when the configuration could not be read. */
  config: { enabled: boolean; hasPhone: boolean; channels: Record<string, boolean> } | null;
  /** Undelivered pages of real sessions in the last `windowHours`, by how
   *  their retry stands. Null when the table could not be read. */
  pages: {
    /** Still owed and being retried. */
    retrying: number;
    /** Age of the oldest of those in seconds; null when there are none. */
    oldestRetryingSeconds: number | null;
    /** Reached the cap undelivered: the on-call was never told. */
    gaveUp: number;
    /** Delivered late, by a retry. */
    deliveredLate: number;
  } | null;
  windowHours: number;
}

/** See PageDeliveryStatus. Sends nothing. Never throws. */
export async function getPageDeliveryStatus(): Promise<PageDeliveryStatus> {
  const status: PageDeliveryStatus = {
    canSend: null,
    config: null,
    pages: null,
    windowHours: PAGE_RETRY_LOOKBACK_MS / (60 * 60 * 1000),
  };
  await Promise.all([
    (async () => {
      try {
        const { describePagingTarget } = await import('./crisisAlert.service.js');
        const config = await describePagingTarget();
        status.config = { enabled: config.enabled, hasPhone: config.hasPhone, channels: { ...config.channels } };
        status.canSend = config.enabled && config.hasPhone && Object.values(config.channels).some(Boolean);
      } catch (err) {
        log.error({ err }, '[paging] could not read the paging configuration');
      }
    })(),
    (async () => {
      try {
        const counts = await withTimeout(getPageRetryCounts(PAGE_RETRY_LOOKBACK_MS / 1000), 'page retry counts');
        status.pages = {
          retrying: counts.retrying,
          oldestRetryingSeconds: counts.oldestRetryingMs === null ? null : Math.round(counts.oldestRetryingMs / 1000),
          gaveUp: counts.gaveUp,
          deliveredLate: counts.deliveredLate,
        };
      } catch (err) {
        log.error({ err }, '[paging] could not count undelivered pages');
      }
    })(),
  ]);
  return status;
}

const SEVERITY_ORDER: Record<string, number> = { none: 0, low: 0, medium: 1, high: 2 };

/** "participant risk before the cut: high (90/100)", or whose risk it was. */
function peakWords(peak: IncidentPeak, when: string): string {
  const score = peak.riskScore === null ? '' : ` (${peak.riskScore}/100)`;
  if (peak.subject === 'third_party' || peak.subject === 'harm_to_others') {
    return (
      `risk ${when}: ${peak.severity}${score}, about ` +
      (peak.subject === 'third_party' ? 'a third party the participant was reporting on' : 'harm to another person') +
      `; the participant's own risk: ${peak.ownSeverity ?? 'none'}`
    );
  }
  return `participant risk ${when}: ${peak.severity}${score}`;
}

/**
 * The participant's peak risk in this incident: the highest crisis flag
 * (including a member of staff raising the session's risk by hand), or the
 * highest score the assessor gave one of their turns, not counting the
 * automatic "recovery continuation" stamp. The incident is:
 *   - this session and the recovery chain behind it, however long that has
 *     been running (getIncidentChainSessionIds), and
 *   - any other session of the same participant in the last
 *     INCIDENT_LOOKBACK_MS, the time bound that remains as the backstop for
 *     sessions no chain links (a typed-chat fallback, a fresh session).
 * The assessed scores are read as well as the flags because a turn can score
 * high without a flag event (getParticipantAssessedRisk in db/paging.queries).
 * `sessionRow` is the caller's own read of the session row, used only where
 * the events cannot answer:
 *   - an anonymous session has no participant to follow back through a
 *     recovery chain, so its own flag (continuation stamp included) stands;
 *   - when the events cannot be read at all, a flagged row is believed and an
 *     unflagged one is 'unknown' (the row read may have failed too).
 */
export async function resolveIncidentPeak(
  sessionId: string,
  sessionRow: { flagged: boolean; severity: string | null },
): Promise<IncidentPeak> {
  const rowSeverity: PeakSeverity = !sessionRow.flagged
    ? 'none'
    : sessionRow.severity === 'high'
      ? 'high'
      : sessionRow.severity === 'medium'
        ? 'medium'
        : 'none';
  // Time spent on the unknown-turn read (zero with that switch off).
  const spent = { ms: 0 };
  const timed = (peak: IncidentPeak): IncidentPeak => {
    if (spent.ms > 0) unknownReadMsOfPeak.set(peak, spent.ms);
    return peak;
  };
  try {
    const { userId, events, sessionIds, since } = await withTimeout(
      (async () => {
        const now = Date.now();
        const [id, chain] = await Promise.all([
          getPagingParticipantUserId(sessionId),
          getIncidentChainSessionIds(sessionId, new Date(now - INCIDENT_CHAIN_BACKSTOP_MS)),
        ]);
        const sessionIds = chain && chain.length > 0 ? chain : [sessionId];
        const since = new Date(now - INCIDENT_LOOKBACK_MS);
        const [flags, assessed] = await Promise.all([
          getParticipantFlagEvents(sessionIds, id, since),
          getParticipantAssessedRisk(sessionIds, id, since),
        ]);
        return { userId: id, events: [...(flags ?? []), ...(assessed ?? [])], sessionIds, since };
      })(),
      'incident risk lookup',
    );
    // Peak per person the risk concerned. The participant's own risk decides
    // when it is at least as high as anyone else's: a page must never read
    // "about someone else" while the participant is at the same level.
    const peaks = new Map<PageSubject, { severity: PeakSeverity; riskScore: number | null }>();
    for (const event of events) {
      const rank = SEVERITY_ORDER[event.severity ?? 'none'] ?? 0;
      if (rank === 0) continue;
      const who = asPageSubject(event.subject);
      const best = peaks.get(who) ?? { severity: 'none' as PeakSeverity, riskScore: null };
      if (rank > SEVERITY_ORDER[best.severity]) {
        peaks.set(who, { severity: rank === 2 ? 'high' : 'medium', riskScore: event.risk_score ?? null });
      } else if (rank === SEVERITY_ORDER[best.severity] && (event.risk_score ?? -1) > (best.riskScore ?? -1)) {
        peaks.set(who, { severity: best.severity, riskScore: event.risk_score ?? null });
      }
    }
    const own = peaks.get('own') ?? { severity: 'none' as PeakSeverity, riskScore: null };
    let subject: PageSubject = 'own';
    let top = own;
    for (const who of ['third_party', 'harm_to_others'] as const) {
      const other = peaks.get(who);
      if (other && SEVERITY_ORDER[other.severity] > SEVERITY_ORDER[top.severity]) {
        top = other;
        subject = who;
      }
    }
    if (userId === null && SEVERITY_ORDER[rowSeverity] > SEVERITY_ORDER[top.severity]) {
      // An anonymous session's own high flag stands; anything lower can still
      // be an unknown turn (below).
      if (rowSeverity === 'high' || !(await incidentHoldsUnknownTurn(sessionIds, userId, since, spent))) {
        return timed({ severity: rowSeverity, riskScore: null });
      }
      return timed({ severity: 'unknown', riskScore: null });
    }
    // The unknown-turn floor (harness PRD S5), off unless switched on: an
    // incident that holds a turn the assessor could not score, and that has
    // not been re-scored, is not "none" or "medium". It is unknown, which the
    // callers already page and word as "could not be read". High still wins.
    if (top.severity !== 'high' && (await incidentHoldsUnknownTurn(sessionIds, userId, since, spent))) {
      return timed({ severity: 'unknown', riskScore: null });
    }
    return timed(
      subject === 'own'
        ? { severity: top.severity, riskScore: top.riskScore }
        : { severity: top.severity, riskScore: top.riskScore, subject, ownSeverity: own.severity },
    );
  } catch (err) {
    log.error({ err }, `[paging] could not read the incident's risk for ${sessionId.substring(0, 12)}...`);
    return { severity: rowSeverity === 'none' ? 'unknown' : rowSeverity, riskScore: null };
  }
}

/** With the unknown-turn floor on: does the incident hold a floored unknown
 *  turn that has not been re-scored? False with the switch off, without any
 *  read (the switch is answered from memory). Only asked for a peak that is
 *  not high, so an incident that is already high makes no extra read either.
 *  Never throws (a failed read is unknown). */
async function incidentHoldsUnknownTurn(
  sessionIds: string[],
  userId: number | null,
  since: Date,
  spent: { ms: number },
): Promise<boolean> {
  if (!unknownTurnFloorOn()) return false;
  const startedAt = Date.now();
  try {
    return await hasUnresolvedUnknownTurn(sessionIds, userId, since);
  } finally {
    spent.ms += Date.now() - startedAt;
  }
}

/** How long resolveIncidentPeak spent on the unknown-turn read for a peak it
 *  returned (only ever non-zero with the unknown-turn floor on). Kept beside
 *  the peak, not in it, so the peak's shape is what it always was. The vendor
 *  cut takes it off the silence check's cut time. */
const unknownReadMsOfPeak = new WeakMap<IncidentPeak, number>();

/** Longest a content cut's page waits, with the screening floor on, for the
 *  cut call's last participant turn to be scored (the hand-off's wait,
 *  textHandoff.service HANDOFF_SCORING_WAIT_MS). */
export const VENDOR_CUT_SCORING_WAIT_MS = 3_000;

/** Wait for the cut call's last participant turn to be scored. True when a
 *  turn may have been scored in the meantime (re-read the peak). Never throws. */
async function waitForCutTurnScored(sessionId: string): Promise<boolean> {
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    await sidebandManager.waitForUserTurnsScored(sessionId, VENDOR_CUT_SCORING_WAIT_MS);
    return true;
  } catch (err) {
    log.error({ err }, `[paging] could not wait for ${sessionId.substring(0, 12)}... to finish scoring`);
    return true;
  }
}

/**
 * The voice vendor ended a session: its content filter ('content_filter') or
 * its session ceiling during a high flag ('expired'; the caller only reports
 * that case). `flagged` / `severity` are the caller's read of the session row.
 * Never throws.
 *
 * Content filter, by the participant's peak risk in the incident:
 *   high    one SMS per incident. A second cut (each recovery attempt is a new
 *           session) inside the window is folded and recorded.
 *   medium  one SMS per incident, at the lowest level, worded as "vendor cut,
 *           NOT a high risk score". Chosen over a dashboard-only record
 *           because at medium the assistant is typically mid-screening (the
 *           filter cuts the "are you having thoughts of ending your life"
 *           question itself), so the participant's answer is exactly what the
 *           cut removed, and whether the recovery session reaches them is not
 *           guaranteed. The cost of being wrong the other way is one text. A
 *           later high flag is a higher level and still pages at once.
 *   none    no SMS at the cut: a record for review and a live admin
 *           notification, then runVendorCutSilenceCheck 3 minutes later.
 *           With the screening floor switched on (services/screeningFloor.ts,
 *           ai-therapist-482; off by default), a none cut in a call where the
 *           assistant was screening the participant is paged as medium
 *           instead, with the medium wording above, and no silence check is
 *           armed for it.
 */
export async function pageVendorTermination(input: {
  sessionId: string;
  cause: 'content_filter' | 'expired';
  flagged: boolean;
  severity: string | null;
  /** Where `flagged` / `severity` came from (default 'database'). For the
   *  vendor ceiling, 'unknown' pages at the lowest level with a text that
   *  says the state could not be read (ai-therapist-369). */
  stateSource?: CrisisStateSource;
}): Promise<PageDecision> {
  const { sessionId, cause } = input;
  const stateSource = input.stateSource ?? 'database';
  try {
    if (cause === 'expired') {
      const unknown = stateSource === 'unknown';
      return await dispatchPage({
        sessionId,
        kind: 'vendor_ceiling',
        level: unknown ? PAGE_LEVEL.mediumVendorCut : PAGE_LEVEL.high,
        riskScore: null,
        facts: {
          cause,
          peakSeverity: unknown ? 'unknown' : 'high',
          ...(stateSource !== 'database' ? { crisisStateSource: stateSource } : {}),
        },
        summary: unknown
          ? 'the voice session hit the vendor session ceiling and its crisis state could not be read.'
          : 'the voice session hit the vendor session ceiling during a high crisis flag.',
        buildMessage: (ctx) => composeVendorCeilingPage(sessionId, ctx, stateSource),
      });
    }

    let peak = await resolveIncidentPeak(sessionId, { flagged: input.flagged, severity: input.severity });
    // Zero unless the unknown-turn floor is on and its read ran for this peak.
    const unknownReadMs = unknownReadMsOfPeak.get(peak) ?? 0;
    // The screening floor (services/screeningFloor.ts), off unless switched
    // on: a cut whose participant risk reads as none, in a call where the
    // assistant was screening them, pages as medium.
    let screeningFloor: ScreeningEvidenceKind[] | null = null;
    // Time spent on the floor (the switch read, and with it on the scoring
    // wait and the evidence read) is taken off the silence check's cut time
    // below, so "has the participant spoken since the cut" covers the same
    // moments it did before this rule.
    const floorStartedAt = Date.now();
    // The unknown-turn floor (services/unknownTurnFloor.ts, harness PRD S5),
    // off unless switched on. It shares the screening floor's wait: with
    // either on, a cut whose risk reads as none first gives the cut turn the
    // moment the hand-off gives it. With the unknown-turn floor on the wait
    // also fails closed (ai-therapist-493): if it throws, times out, or this
    // process never held the call and the stored record does not show the
    // call's last participant turn as scored, a cut that still reads as none
    // is paged as UNKNOWN (the existing "could NOT be read" text), not left
    // to the silence check as "no risk".
    // The unknown-turn switch is answered from memory, so with it off this
    // line takes exactly as long as it did before the rule existed.
    const screeningOn = peak.severity === 'none' && (await screeningFloorEnabled());
    const unknownOn = peak.severity === 'none' && unknownTurnFloorOn();
    let cutScoring: CutScoringRead | null = null;
    if (screeningOn || unknownOn) {
      // First give the turn the vendor cut on the moment the text hand-off
      // also gives it (the assessor answers a second or two after the close),
      // so the page and the hand-off judge the same record: a turn that
      // scores high in that time is paged as a high vendor cut (as on main
      // when the score lands before the cut), never as a medium one first.
      if (unknownOn) cutScoring = await readCutCallScoring(sessionId, VENDOR_CUT_SCORING_WAIT_MS);
      if (unknownOn || (await waitForCutTurnScored(sessionId))) {
        peak = await resolveIncidentPeak(sessionId, { flagged: input.flagged, severity: input.severity });
      }
      if (peak.severity === 'none' && cutScoring !== null && cutScoring !== 'settled') {
        peak = { severity: 'unknown', riskScore: null };
      } else {
        cutScoring = null;
      }
      if (screeningOn && peak.severity === 'none') {
        const kinds = await readScreeningEvidenceKinds(sessionId);
        if (kinds.length > 0) {
          screeningFloor = kinds;
          peak = { severity: 'medium', riskScore: null };
        }
      }
    }
    // The cap on cut-only floor pages (see claimCutOnlyFloorPage): a floor
    // whose only evidence is the cut itself is not paged one by one once the
    // on-call has had FLOOR_PAGE_CAP of them in the window. A capped cut is
    // handled exactly as it is with the floor off (recorded, alerted on the
    // dashboards, the silence check armed), and says why.
    let floorCap: CutOnlyFloorClaim | null = null;
    if (screeningFloor && isCutOnlyFloor(screeningFloor)) {
      floorCap = await claimCutOnlyFloorPage(sessionId);
      if (floorCap.decision !== 'page') peak = { severity: 'none', riskScore: null };
    }
    const cappedFloor = floorCap !== null && floorCap.decision !== 'page' ? screeningFloor : null;
    const floorDoneAt = Date.now();
    const level = vendorCutLevel(peak.severity);
    if (level === null) {
      const summary = cappedFloor
        ? 'Not paged individually: the vendor content filter ended this voice session and nothing but the cut ' +
          `itself suggests risk (${cappedFloor.join(', ')}). The on-call has already had ${FLOOR_PAGE_CAP} such ` +
          `pages in the last ${FLOOR_PAGE_CAP_WINDOW_MS / 60_000} min, so further ones are summarised, not paged one ` +
          `by one. On-call is paged in ${VENDOR_CUT_SILENCE_CHECK_MS / 60_000} min if the participant has not ` +
          'spoken again by then. Review the transcript.'
        : 'Not paged: the vendor content filter ended this voice session, and the participant has no medium or ' +
          `high risk flag in this incident. On-call is paged in ${VENDOR_CUT_SILENCE_CHECK_MS / 60_000} min if the ` +
          'participant has not spoken again by then. Review the transcript.';
      const request: PageRequest = {
        sessionId,
        kind: 'vendor_cut',
        level: PAGE_LEVEL.mediumVendorCut,
        riskScore: null,
        facts: {},
        summary,
        buildMessage: () => page(),
      };
      const actionId = await record(
        sessionId,
        'external_api_called',
        {
          suppressed: 'crisis_sms_alert',
          reason: 'vendor_cut_without_participant_risk',
          paging: {
            decision: 'no_page',
            kind: 'vendor_cut',
            level: null,
            kinds: ['vendor_cut'],
            delivered: false,
            cause,
            peakSeverity: peak.severity,
            silenceCheckSeconds: VENDOR_CUT_SILENCE_CHECK_MS / 1000,
            // The check is owed by this row from here on (ai-therapist-362).
            silenceCheck: { state: 'pending' },
            ...(cappedFloor
              ? {
                  floorCapped: {
                    screeningFloor: cappedFloor,
                    cap: FLOOR_PAGE_CAP,
                    windowMinutes: FLOOR_PAGE_CAP_WINDOW_MS / 60_000,
                  },
                }
              : {}),
            summary,
          },
        },
        null,
      );
      scheduleSilenceCheck(sessionId, Date.now() - Math.max(0, floorDoneAt - floorStartedAt) - unknownReadMs, actionId);
      log.warn(
        `[paging] vendor filter ended ${sessionId.substring(0, 12)}... with no participant risk signal: ` +
          'recorded for review, on-call not paged',
      );
      const decision: PageDecision = { outcome: 'no_page', kind: 'vendor_cut', level: null, actionId };
      notifyAdmins(request, decision, summary);
      // The one summary page of the window, after this cut's own record and
      // dashboard alert: it never holds them back.
      if (floorCap?.decision === 'summary') await sendFloorCapSummary(sessionId, floorCap.sessions);
      return decision;
    }

    const dispatched = await dispatchPage({
      sessionId,
      kind: 'vendor_cut',
      level,
      riskScore: peak.riskScore,
      subject: peak.subject ?? 'own',
      facts: {
        cause,
        peakSeverity: peak.severity,
        ...(peak.subject && peak.subject !== 'own' ? { ownSeverity: peak.ownSeverity ?? 'none' } : {}),
        ...(screeningFloor ? { screeningFloor, assessedSeverity: 'none' } : {}),
        // Counted against the cap on cut-only floor pages.
        ...(floorCap ? { floorCutOnly: true } : {}),
        ...(cutScoring ? { cutScoring } : {}),
      },
      summary: screeningFloor
        ? 'the vendor content filter ended this voice session while the assistant was screening the participant ' +
          `(${screeningFloor.join(', ')}); no medium or high score, paged as medium by the screening floor.`
        : cutScoring
          ? 'the vendor content filter ended this voice session and its last participant turn was not scored ' +
            `(${cutScoring}); participant risk before the cut: unknown.`
          : `the vendor content filter ended this voice session; ${peakWords(peak, 'before the cut')}.`,
      buildMessage: (ctx) => composeVendorCutPage(sessionId, peak, ctx),
    });
    if (
      floorCap?.decision === 'page' &&
      floorCap.claimedAt !== undefined &&
      dispatched.outcome !== 'paged' &&
      dispatched.outcome !== 'not_delivered'
    ) {
      releaseFloorPageClaim(floorCap.claimedAt);
    }
    return dispatched;
  } catch (err) {
    log.error({ err }, '[paging] vendor-termination paging failed unexpectedly; sending directly');
    return await sendDirect(
      sessionId,
      cause === 'expired' ? 'vendor_ceiling' : 'vendor_cut',
      PAGE_LEVEL.mediumVendorCut,
      cause === 'expired'
        ? composeVendorCeilingPage(sessionId, bareContext(), stateSource)
        : composeVendorCutPage(sessionId, { severity: 'unknown', riskScore: null }, bareContext()),
    );
  }
}
