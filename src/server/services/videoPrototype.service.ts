// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY (harness PRD,
// "Video", staged path step 1; vocabulary in shared/videoPrototype.ts).
//
// This file is where the server decides. Three locks; the first closed one
// ends the check (so on prod, where lock 1 is closed, nothing after it runs:
// no database read, no model read):
//
//   1. STAGE      process.env.DEMO_SITE === 'true'. The stage compose file
//                 pins it 'true'; docker-compose.prod.yml pins it 'false',
//                 over whatever the box's .env says.
//   2. SWITCH     system_config `video_input_prototype` is a literal
//                 {"enabled": true}. Read through a short cache with a
//                 timeout; absent, malformed, unreadable and slow are off.
//   3. ACCOUNT    the browser session is signed in and the account is a demo
//                 account (role 'demo'), a sandbox account (users.is_sandbox,
//                 stamped on the session at login) or a researcher, so the
//                 study team can try it from their own account (owner,
//                 2026-12-22). A study participant, an anonymous browser, a
//                 therapist and a caseworker are NOT eligible. A demo or
//                 sandbox session is stored is_demo = TRUE; a researcher's is
//                 not, which is one more reason lock 1 is stage only.
//
// (Lock 3 is evaluated before lock 2 only because it costs nothing.)
//
// On top of the locks, three preconditions, each fail-closed:
//   - the perception indicator (P2) is on: the camera is never on without the
//     indicator that says so;
//   - the configured voice model is one whose documentation says it accepts
//     video (VIDEO_CAPABLE_MODELS);
//   - the sideband is enabled, and at each grant step connected to the call
//     (the server has to see the call to end a grant; an ended call has none).
//
// What the server holds about a call: whether video was negotiated when it
// was created, and where its current grant is (offered, accepted, on). In
// memory only; a restart forgets it, and a forgotten call gets no grant.
//
// What is stored: one `client_events` row per grant event
// (video_grant_offered / accepted / declined / started / stopped), with the
// session id, the account, the server's time and at most a reason from a
// fixed list. No picture, no description of one, nothing derived from one:
// the server never receives a frame (video goes from the browser to the
// voice vendor over the call's own connection).
//
// Safety: a clinical steer on a call ends its grant (noteClinicalSteer, called
// by the sideband AFTER the steer has been sent, or when it could not be sent
// at all; never awaited, never throwing) and no new grant is offered on that
// call. The sideband closing ends it too (noteSidebandDown): a grant needs the
// server watching the call for its whole life. Nothing in the crisis pipeline
// waits for, reads or depends on anything here.
//
// The lease: ending a grant is not left to one socket message arriving. While
// a grant may continue the server renews a short lease over the page's socket
// (VIDEO_GRANT_LEASE_EVENT every VIDEO_GRANT_LEASE_RENEW_MS); the browser
// releases the camera by itself when renewals stop or its socket drops. Each
// renewal checks again: not blocked, no risk signal, stage, the switch, the
// sideband connected. Once a call is blocked no renewal is ever sent again,
// and a socket that rejoins the call's room is told so (replayVideoGrantBlock).
import type { SessionData } from 'express-session';
import { createLogger } from '../utils/logger.js';
import { insertClientEvent } from '../db/clientEvents.queries.js';
import { participantSwitchEnabled } from './participantExperience.service.js';
import { hasEmittedRiskResources } from './crisisResources.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { PERCEPTION_INDICATOR_CONFIG_KEY } from '../../shared/participantExperience.js';
import {
  VIDEO_CAPABLE_MODELS,
  VIDEO_GRANT_END_EVENT,
  VIDEO_GRANT_LEASE_EVENT,
  VIDEO_GRANT_LEASE_MS,
  VIDEO_GRANT_LEASE_RENEW_MS,
  VIDEO_GRANT_QUIET_NOTE_REASONS,
  VIDEO_INPUT_PROTOTYPE_CONFIG_KEY,
  VIDEO_MODEL_NOTE_OFF,
  VIDEO_MODEL_NOTE_ON,
  isVideoGrantReason,
  videoGrantEventKind,
  type VideoGrantEvent,
  type VideoGrantReason,
} from '../../shared/videoPrototype.js';

const log = createLogger('videoPrototype');

type BrowserSession = Partial<Pick<SessionData, 'userId' | 'userRole' | 'isSandbox'>> | null | undefined;

// ---- lock 1: stage -------------------------------------------------------------

export function isStageDeployment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DEMO_SITE === 'true';
}

// ---- lock 3: the account ---------------------------------------------------------

/** Signed in, and a demo, sandbox or researcher account. Never a study participant. */
export function isPrototypeAccount(session: BrowserSession): boolean {
  if (!session || typeof session.userId !== 'number') return false;
  return session.userRole === 'demo' || session.userRole === 'researcher' || session.isSandbox === true;
}

// ---- lock 2: the switch, through a cache -----------------------------------------

/** How long one reading of the switch is reused. */
export const VIDEO_SWITCH_CACHE_MS = 10_000;

let switchReading: { on: boolean; at: number } | null = null;
let switchInFlight: Promise<boolean> | null = null;

/** Is the switch on? Never throws; anything but a clean `true` is off. */
export async function videoSwitchEnabled(now: number = Date.now()): Promise<boolean> {
  if (switchReading && now - switchReading.at < VIDEO_SWITCH_CACHE_MS) return switchReading.on;
  switchInFlight ??= participantSwitchEnabled(VIDEO_INPUT_PROTOTYPE_CONFIG_KEY)
    .catch(() => false)
    .then((on) => {
      switchReading = { on, at: Date.now() };
      switchInFlight = null;
      return on;
    });
  return switchInFlight;
}

/** Test hook: forget the cached reading and every call. */
export function _resetVideoPrototypeForTests(): void {
  switchReading = null;
  switchInFlight = null;
  for (const state of calls.values()) stopLease(state);
  calls.clear();
  sidebandModule = null;
}

// ---- the decision ----------------------------------------------------------------

export interface VideoPrototypeDecision {
  open: boolean;
  /** The first thing that said no; for logs and tests, never for the browser. */
  closedBy: 'stage' | 'account' | 'switch' | 'perception_indicator' | 'voice_model' | 'sideband' | null;
}

const closed = (closedBy: NonNullable<VideoPrototypeDecision['closedBy']>): VideoPrototypeDecision => ({
  open: false,
  closedBy,
});

/**
 * Is the prototype open for this browser session? The three locks, then the
 * preconditions. Never throws. `aiModel` is passed by a caller that has
 * already read it; otherwise it is read here, last.
 */
export async function videoPrototypeDecision(
  session: BrowserSession,
  options: { aiModel?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<VideoPrototypeDecision> {
  const env = options.env ?? process.env;
  try {
    if (!isStageDeployment(env)) return closed('stage');
    if (!isPrototypeAccount(session)) return closed('account');
    if (!(await videoSwitchEnabled())) return closed('switch');
    if (env.SIDEBAND_ENABLED === 'false') return closed('sideband');
    if (!(await participantSwitchEnabled(PERCEPTION_INDICATOR_CONFIG_KEY))) return closed('perception_indicator');
    let model = options.aiModel;
    if (model === undefined) {
      const { getAiModel } = await import('../db/index.js');
      model = await getAiModel();
    }
    if (!VIDEO_CAPABLE_MODELS.includes(model)) return closed('voice_model');
    return { open: true, closedBy: null };
  } catch (err) {
    log.warn({ err }, 'could not decide the video prototype; treating it as closed');
    return closed('switch');
  }
}

export async function videoPrototypeOpen(
  session: BrowserSession,
  options: { aiModel?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  return (await videoPrototypeDecision(session, options)).open;
}

// ---- calls and their grants --------------------------------------------------------

type GrantPhase = 'none' | 'offered' | 'accepted' | 'on';

interface CallState {
  phase: GrantPhase;
  /** A clinical steer was sent on this call: no grant from here on. */
  blocked: boolean;
  registeredAt: number;
  /** The account that reported the grant's steps, for a stop the server records itself. */
  userId: number | null;
  /** The lease renewal timer; null when no grant is being kept alive. */
  lease: ReturnType<typeof setInterval> | null;
}

const calls = new Map<string, CallState>();
const MAX_CALLS = 500;
const CALL_TTL_MS = 3 * 60 * 60 * 1000;

/** The call was created with video negotiated (all locks held at that moment). */
export function registerVideoCall(sessionId: string, now: number = Date.now()): void {
  if (calls.size >= MAX_CALLS) {
    for (const [id, state] of calls) if (now - state.registeredAt > CALL_TTL_MS) forgetVideoCall(id);
    if (calls.size >= MAX_CALLS) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) forgetVideoCall(oldest);
    }
  }
  forgetVideoCall(sessionId);
  calls.set(sessionId, { phase: 'none', blocked: false, registeredAt: now, userId: null, lease: null });
}

export function forgetVideoCall(sessionId: string): void {
  const state = calls.get(sessionId);
  if (state) stopLease(state);
  calls.delete(sessionId);
}

/** For tests: is this call closed to grants (a steer, a lost sideband, a closed lock)? */
export function videoCallBlocked(sessionId: string): boolean | null {
  return calls.get(sessionId)?.blocked ?? null;
}

/** For tests and the route: where this call's grant is, or null when the call is not known. */
export function videoGrantPhase(sessionId: string): GrantPhase | null {
  return calls.get(sessionId)?.phase ?? null;
}

async function record(
  sessionId: string,
  userId: number | null,
  event: VideoGrantEvent,
  reason: VideoGrantReason | null,
): Promise<boolean> {
  try {
    await insertClientEvent({
      sessionId,
      userId,
      kind: videoGrantEventKind(event),
      detail: reason ? { reason } : null,
      userAgent: null,
    });
    return true;
  } catch (err) {
    // Loud: a grant that happened and is not on record is a session nobody
    // can find to exclude.
    noteSafetyWriteLost('video_grant_event');
    log.error({ err, sessionId, event }, 'VIDEO GRANT EVENT NOT RECORDED');
    return false;
  }
}

/** Quiet context for the voice model, over the sideband. Never throws, never awaited by a caller. */
function tellModel(sessionId: string, note: string): void {
  void (async () => {
    try {
      const { sidebandManager } = await import('./sidebandManager.service.js');
      if (!sidebandManager.isConnected(sessionId)) return;
      await sidebandManager.appendThinking(sessionId, note);
    } catch (err) {
      log.warn({ err, sessionId }, 'could not send the camera note to the voice model');
    }
  })();
}

type SidebandModule = typeof import('./sidebandManager.service.js');
/** Loaded on first use (the sideband imports this file, so not at the top). */
let sidebandModule: SidebandModule | null = null;

/**
 * Is the server's own connection to this call up? Without it the server
 * cannot see the call (no transcript, no crisis scoring, no steer to end a
 * grant on), and a call that has ended has none: no grant then. Never throws.
 */
async function sidebandSeesCall(sessionId: string): Promise<boolean> {
  try {
    sidebandModule ??= await import('./sidebandManager.service.js');
    return sidebandModule.sidebandManager.isConnected(sessionId) === true;
  } catch {
    return false;
  }
}

// ---- the lease ---------------------------------------------------------------------

function stopLease(state: CallState): void {
  if (state.lease !== null) {
    clearInterval(state.lease);
    state.lease = null;
  }
}

function emitToCall(sessionId: string, event: string, payload: Record<string, unknown>): void {
  global.io?.to(`session:${sessionId}`).emit(event, payload);
}

/**
 * The server ends whatever grant this call has, itself: the lease stops, the
 * end is put on record here (the browser may be unreachable), and the browser
 * is told. `block` closes the call to further grants. Synchronous up to the
 * record write, never throws.
 */
function endGrantFromServer(sessionId: string, state: CallState, reason: VideoGrantReason, block: boolean): void {
  try {
    if (block) state.blocked = true;
    stopLease(state);
    const was = state.phase;
    if (was === 'none') return;
    state.phase = 'none';
    void record(sessionId, state.userId, was === 'offered' ? 'declined' : 'stopped', reason);
    emitToCall(sessionId, VIDEO_GRANT_END_EVENT, { sessionId, reason });
  } catch (err) {
    log.error({ err, sessionId, reason }, 'could not end the camera grant from the server');
  }
}

/**
 * One renewal. Sent only while everything a grant needs still holds; the
 * first thing that does not hold ends the grant instead, and blocks the call.
 * Never throws.
 */
export async function renewVideoLease(sessionId: string): Promise<boolean> {
  const state = calls.get(sessionId);
  if (!state) return false;
  try {
    if (state.phase !== 'accepted' && state.phase !== 'on') {
      stopLease(state);
      return false;
    }
    if (state.blocked || hasEmittedRiskResources(sessionId)) {
      endGrantFromServer(sessionId, state, 'safety', true);
      return false;
    }
    if (!isStageDeployment() || !(await videoSwitchEnabled())) {
      if (calls.get(sessionId) === state) endGrantFromServer(sessionId, state, 'server_refused', true);
      return false;
    }
    if (!(await sidebandSeesCall(sessionId))) {
      if (calls.get(sessionId) === state) endGrantFromServer(sessionId, state, 'monitor_lost', true);
      return false;
    }
    // The checks awaited: the call may have been steered or stopped meanwhile.
    if (calls.get(sessionId) !== state || state.blocked) return false;
    if (state.phase !== 'accepted' && state.phase !== 'on') return false;
    emitToCall(sessionId, VIDEO_GRANT_LEASE_EVENT, { sessionId, ttlMs: VIDEO_GRANT_LEASE_MS });
    return true;
  } catch (err) {
    log.error({ err, sessionId }, 'camera lease renewal failed; ending the grant');
    endGrantFromServer(sessionId, state, 'server_refused', true);
    return false;
  }
}

function startLease(sessionId: string, state: CallState): void {
  stopLease(state);
  state.lease = setInterval(() => void renewVideoLease(sessionId), VIDEO_GRANT_LEASE_RENEW_MS);
  state.lease.unref?.();
  void renewVideoLease(sessionId);
}

export interface GrantEventResult {
  /** May the browser go on to the next step (show the ask, open the camera, keep it on)? */
  allowed: boolean;
  /** Was a row written? */
  recorded: boolean;
}

const REFUSED: GrantEventResult = { allowed: false, recorded: false };

/**
 * One step of a grant, reported by the browser that owns the call. The server
 * decides whether the step may happen and records it when it does. A step
 * that is out of order, or on a call video was not negotiated for, is refused
 * and nothing is recorded. A stop is never refused.
 */
export async function handleVideoGrantEvent(input: {
  session: BrowserSession;
  sessionId: string;
  event: VideoGrantEvent;
  reason?: unknown;
}): Promise<GrantEventResult> {
  const { session, sessionId, event } = input;
  const state = calls.get(sessionId);
  if (!state) return REFUSED;
  const userId = typeof session?.userId === 'number' ? session.userId : null;
  state.userId = userId;
  const reason = isVideoGrantReason(input.reason) ? input.reason : null;

  if (event === 'stopped') {
    if (state.phase !== 'accepted' && state.phase !== 'on') return { allowed: true, recorded: false };
    const wasOn = state.phase === 'on';
    state.phase = 'none';
    stopLease(state);
    const stopReason = reason ?? 'error';
    const recorded = await record(sessionId, userId, 'stopped', stopReason);
    if (wasOn && !state.blocked && VIDEO_GRANT_QUIET_NOTE_REASONS.includes(stopReason)) {
      tellModel(sessionId, VIDEO_MODEL_NOTE_OFF);
    }
    return { allowed: true, recorded };
  }

  if (event === 'declined') {
    if (state.phase !== 'offered') return REFUSED;
    state.phase = 'none';
    return { allowed: true, recorded: await record(sessionId, userId, 'declined', reason ?? 'participant_declined') };
  }

  // A new offer from the browser that owns the camera means it holds no
  // grant now. If the server still thinks one is open (a stop report that
  // never arrived), close it on the record first.
  if (event === 'offered' && state.phase !== 'none') {
    const open = state.phase === 'accepted' || state.phase === 'on';
    state.phase = 'none';
    stopLease(state);
    if (open) await record(sessionId, userId, 'stopped', 'error');
  }

  // offered, accepted, started: every lock again, and no risk signal on the call.
  const expected: GrantPhase = event === 'offered' ? 'none' : event === 'accepted' ? 'offered' : 'accepted';
  if (state.phase !== expected) return REFUSED;
  if (
    state.blocked ||
    hasEmittedRiskResources(sessionId) ||
    !(await videoPrototypeOpen(session)) ||
    !(await sidebandSeesCall(sessionId))
  ) {
    // A step refused part-way leaves no grant behind.
    if (calls.get(sessionId) === state && state.phase === expected && event !== 'started') state.phase = 'none';
    return REFUSED;
  }
  // The checks above awaited: the call may have been steered meanwhile.
  if (calls.get(sessionId) !== state || state.phase !== expected || state.blocked) return REFUSED;

  state.phase = event === 'offered' ? 'offered' : event === 'accepted' ? 'accepted' : 'on';
  // The lease starts with the yes, so it is already running (and has been
  // renewed) by the time the camera could come on; `started` renews at once.
  if (event === 'accepted') startLease(sessionId, state);
  else if (event === 'started') void renewVideoLease(sessionId);
  const recorded = await record(sessionId, userId, event, null);
  if (event === 'started') tellModel(sessionId, VIDEO_MODEL_NOTE_ON);
  return { allowed: true, recorded };
}

/**
 * A clinical steer was just sent on this call, or could not be sent (called
 * by the sideband either way). Ends any grant on it and closes the call to
 * further grants. Synchronous, never throws, does nothing for a call without
 * video (every call outside the prototype): one Map lookup.
 */
export function noteClinicalSteer(sessionId: string): void {
  const state = calls.get(sessionId);
  if (!state) return;
  endGrantFromServer(sessionId, state, 'safety', true);
}

/**
 * The server's connection to this call closed, or was found closed when
 * something had to be sent on it. Nothing is watching the call, so any grant
 * ends and the call is closed to further grants, also if the sideband later
 * reconnects. Synchronous, never throws, one Map lookup outside the prototype.
 */
export function noteSidebandDown(sessionId: string): void {
  const state = calls.get(sessionId);
  if (!state) return;
  endGrantFromServer(sessionId, state, 'monitor_lost', true);
}

/**
 * A socket has (re)joined this call's room. If the call is closed to grants,
 * say so again: the first message may have been sent while that socket was
 * away. Never throws; nothing is sent for a call without video.
 */
export function replayVideoGrantBlock(sessionId: string, emit: (event: string, payload: unknown) => void): void {
  try {
    const state = calls.get(sessionId);
    if (!state) return;
    if (!state.blocked && !hasEmittedRiskResources(sessionId)) return;
    emit(VIDEO_GRANT_END_EVENT, { sessionId, reason: 'safety' });
  } catch (err) {
    log.error({ err, sessionId }, 'could not replay the camera block to a rejoining socket');
  }
}
