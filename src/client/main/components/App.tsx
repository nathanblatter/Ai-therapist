import { useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { Loader } from 'react-feather';
import ChatLog from './ChatLog';
import SessionControls, { SessionEndingNotice } from './SessionControls';
import SessionSettings from './SessionSettings';
import PreSessionCheckIn, { type CheckinData } from './PreSessionCheckIn';
import ConsentScreen from './ConsentScreen';
import QuietHoursScreen from './QuietHoursScreen';
import StudyStatusScreen from './StudyStatusScreen';
import SessionLimitScreen from './SessionLimitScreen';
import { sessionLimitNotice, type SessionLimitNotice } from '../lib/sessionLimitNotice';
import { createLogBatcher, type LogBatcher } from '../lib/logBatch';
import ExerciseOverlay, { type ActiveExercise } from './ExerciseOverlay';
import ToolOverlays, {
  RaisedCrisisCard,
  resourceCardListsCrisisNumbers,
  type ToolUI,
  type SafetyPlanData,
} from './ToolOverlays';
import PendingToolNotice from './PendingToolNotice';
import {
  emptySlot,
  presentOverlay,
  replaceOverlay,
  closeOverlay,
  dropHeld,
  type OverlaySlot,
} from '../lib/overlaySlot';
import PostSessionScreen, {
  type PostSessionData,
  type SessionRecapData,
  type SharedWriteup,
} from './PostSessionScreen';
import ModerationRecoveryScreen, { type ModerationRecoveryStage } from './ModerationRecoveryScreen';
import Header from './Header';
import Home from './Home';
import Messages from './Messages';
import VoiceOrb from './VoiceOrb';
import { initializeLogger } from '../utils/logger';
import ToastContainer, { toast } from '../../shared/components/Toast';
import BugReport from './BugReport';
import DemoSwitcher from '../../shared/components/DemoSwitcher';
import { startMixedTee, type AudioTeeHandle } from '../lib/audioTee';
import {
  beaconRecordingTail,
  createAudioUploader,
  drainAndReport,
  endAfterRecordingDrained,
  isMicMuted,
  type AudioUploader,
} from '../lib/audioUploader';
import { createSessionEndGate } from '../lib/sessionEnd';
import {
  causeFromLiveClose,
  causeFromServerStatus,
  createEndCauseTracker,
  endRequestBody,
  fetchSessionEnding,
  placeholderEnding,
  reportEndScreen,
  resolveEnding,
  screenShown,
  type ResolvedEnding,
} from '../lib/sessionEnding';
import { createCrisisSeenTracker } from '../lib/crisisSeen';
import {
  acknowledgeOpeningContract,
  fetchOpeningContractStatus,
  fetchParticipantExperience,
  openingContractDue,
  participantSurfaces,
  type OpeningContractStatus,
} from '../lib/participantExperience';
import { connectionFromPeerState } from '../lib/perception';
import { PARTICIPANT_EXPERIENCE_OFF, type ParticipantExperienceFlags } from '../../../shared/participantExperience';
import type { ClientEndCause, EndScreen } from '../../../shared/sessionEnding';
import PerceptionIndicator, { usePerception } from './PerceptionIndicator';
import VideoGrantPanel from './VideoGrantPanel';
import {
  createVideoGrantController,
  negotiateVideo,
  openCameraTrack,
  reportVideoGrantEvent,
  videoGrantYieldsTo,
  type GrantTransceiver,
  type VideoGrantController,
  type VideoGrantSnapshot,
} from '../lib/videoGrant';
import {
  VIDEO_GRANT_END_EVENT,
  VIDEO_GRANT_LEASE_EVENT,
  isVideoGrantReason,
  videoStartMayRetryAudioOnly,
} from '../../../shared/videoPrototype';
import OpeningContractScreen, { HowThisWorksLink } from './OpeningContractScreen';
import SessionEndingHeader, { StartFailedNotice } from './SessionEndingScreen';
import { createParticipantSocket } from '../lib/participantSocket';
import { GrokVoiceClient } from '../lib/grokVoiceClient';
import { VoiceOverlayGate, type PendingOverlay } from '../lib/voiceOverlayGate';
import type { ToolOverlayOutcome } from '../../../shared/toolOverlayPolicy';
import type { GrokServerMessage } from '../../../shared/grokVoiceProtocol';
import { getUserSocket, closeUserSocket } from '../lib/userSocket';
import { onAccountSignedOut, type AccountSignedOutNotice } from '../lib/accountSignedOut';
import AccountSignedOutScreen from './AccountSignedOutScreen';
import { ACCOUNT_CHANGED_END_REASON } from '../../../shared/accountSignedOut';
import {
  SESSION_START_OK,
  classifySessionStartRefusal,
  describeSessionStartRefusal,
  sessionStartRefused,
  type SessionStartErrorBody,
  type SessionStartResult,
} from '../lib/sessionStartResult';
import { useMessagingUnread } from '../hooks/useMessaging';
import { getStoredTheme, setTheme } from '../../shared/theme';
import { reportClientEvent } from '../utils/telemetry';
import {
  configureEngagementTelemetry,
  installEngagementTracking,
  recordEngagementEvent,
  recordTurnTiming,
  setEngagementSessionId,
} from '../utils/engagementTelemetry';
import type { ChatMessage } from './ChatLog';
// Canonical crisis-contact blob shape is shared with the server (src/shared).
import type { CrisisContact } from '../../../shared/systemConfig';
import { LIVE_RECOVERY_NUDGE_LOG, liveOpeningInstruction, openingPreamble } from '../../../shared/openingPrompt';
import {
  LIVE_OPENING_CLIENT_BACKSTOP_MS,
  clientOpeningFallbackDue,
  liveOpeningScreenText,
} from '../../../shared/liveOpeningWatch';
import { buildRecoverySpeakFirstNudge, recoveryInterimSpokenLine } from '../../../shared/recoveryPrompt';
import { handoffFailedSpokenLine, type HandoffKind, type HandoffReason } from '../../../shared/textHandoff';
import {
  closeDisposition,
  crisisEmergencyMarksCrisis,
  eligibilityGoodbyeFinished,
  HANDOFF_START_TIMEOUT_MS,
  handoffReasonFromClose,
  isModerationStop,
  nextRecoveryStep,
  readHandoffStart,
  recoveryScreenMayClose,
  runVoiceReturn,
  startInterimSpeech,
  VOICE_RETURN_FAILED_NOTICE,
  VOICE_RETURN_REFUSED_NOTICE,
  type HandoffFallback,
  type InterimSpeechEnv,
} from '../lib/crisisRecovery';
import { onVoiceMediumResources, slotWithMediumCard, VOICE_MEDIUM_RESOURCES_EVENT } from '../lib/mediumCrisisCard';
import {
  createCardDelivery,
  crisisNumbersOnScreen,
  fetchPendingCards,
  postCardAck,
  scrollCrisisNumbersIntoView,
  type CardDelivery,
  type CardVerdict,
} from '../lib/crisisCardDelivery';
import { CARD_ACK_EVENT, CARD_DELIVERY_CONFIG_EVENT } from '../../../shared/crisisCardDelivery';
import { HandoffReplyBar, PinnedCrisisCard, useVisualViewportHeight } from './CrisisHandoffPanel';
import { AgentVoiceMutedNotice, useSpeakerMute } from './AgentVoiceMute';
import { elementSink, mayBrowserSpeakAtCut, speakerMutedAtStart } from '../lib/speakerMute';

interface Features {
  output_modalities: string[];
  voice_enabled: boolean;
  chat_enabled: boolean;
  session_recording_enabled?: boolean;
  telemetry_interaction_timing?: boolean;
  telemetry_engagement_events?: boolean;
}

interface SessionSettings {
  voice: string;
  language: string;
}

/** Shape every GPT-Live data-channel event shares. Fields are read per case. */
interface LiveServerEvent {
  type?: string;
  [key: string]: unknown;
}

// GPT-Live caps `session.*.append` content at 500 tokens. We clamp on
// characters rather than risk the API rejecting the event outright: dropping a
// crisis steer because it ran three words long is not an acceptable failure
// mode. Mirrors truncateForAppend in sidebandManager.service.ts.
const MAX_APPEND_CHARS = 1600; // ~500 tokens at a pessimistic 3.2 chars/token

function truncateForAppend(content: string): string {
  if (content.length <= MAX_APPEND_CHARS) return content;
  console.warn(`[Live] Append content truncated from ${content.length} to ${MAX_APPEND_CHARS} chars.`);
  return content.slice(0, MAX_APPEND_CHARS);
}

/** How long to wait for `session.closed` after asking the session to finish. */
const LIVE_CLOSE_TIMEOUT_MS = 15_000;
// What page hide may spend on beacons: the browser's 64 KiB keepalive budget
// less a margin for anything already in flight (ai-therapist-372).
const PAGEHIDE_BEACON_BUDGET_BYTES = 60 * 1024;
/** How long to wait for `session.started` after the SDP answer is applied. */
const LIVE_START_TIMEOUT_MS = 20_000;
/** How long a delegation may run before the "thinking" hint gives up on itself. */
const LIVE_THINKING_TIMEOUT_MS = 20_000;
/**
 * Voice sessions we will start to recover from a content-filter termination
 * (incident 2026-09-11) before falling back to text.
 *
 * Two, not more: the recovery session carries no history and runs a narrow
 * crisis-support prompt, so a filter termination on it is far less likely — but
 * if it happens twice anyway, the platform is refusing this conversation in
 * voice and retrying a third time would just keep hanging up on the participant.
 */
const MAX_VOICE_RECOVERY_ATTEMPTS = 2;
/**
 * How long the recovery flow waits for `session.started` before declaring the
 * attempt dead. Deliberately longer than LIVE_START_TIMEOUT_MS so the start
 * path's own failsafe tears the half-open call down first — the recovery flow
 * never has to run a competing teardown.
 */
const RECOVERY_START_WAIT_MS = LIVE_START_TIMEOUT_MS + 3_000;

/**
 * Resolve once the peer connection has gathered all of its ICE candidates.
 *
 * GPT-Live takes the offer through a single HTTP request, so there is no
 * trickle-ICE path for candidates discovered after we send it — an offer posted
 * early just connects with fewer candidates. The timeout is a deliberate
 * compromise: a network that never reaches 'complete' (a stalled STUN server is
 * the usual cause) should still get a session rather than hang on Start.
 */
function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(() => {
      console.warn('[Live] ICE gathering did not complete in time; sending the offer as gathered.');
      finish();
    }, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
  });
}

/**
 * One caption row on screen.
 *
 * GPT-Live transcript deltas carry no item id and no turn-completed event, so
 * row identity is ours to invent and then keep stable — the captions guide is
 * explicit that deriving it from the (changing) text or from end timestamps
 * breaks as rows grow. `startMs`/`endMs` are positions on the session timeline,
 * not wall-clock times, and are used only for grouping.
 */
interface CaptionRow {
  id: string;
  startMs: number;
  endMs: number;
}

// Fragments from the same speaker within this distance of a row's interval join
// that row. It is an application choice, not a protocol value: a display group
// is not a semantic turn, and both speakers can be mid-row at the same time.
const CAPTION_GAP_MS = 2000;
/** How long a crisis card that was just opened is given to render before the
 *  page asks whether it is really on screen (crisis_card_redelivery only). */
const CARD_RENDER_SETTLE_MS = 500;

export default function App() {
  const [isClient, setIsClient] = useState(false);
  const [isSessionActive, setIsSessionActive] = useState(false);
  const [events, setEvents] = useState<unknown[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [assistantStream, setAssistantStream] = useState('');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const peerConnection = useRef<RTCPeerConnection | null>(null);
  const audioElement = useRef<HTMLAudioElement | null>(null);
  // Batched transcript logger (lib/logBatch.ts). One batcher for the life of
  // the page; these four functions belong to it, not to a render, so handlers
  // registered at session start may keep them.
  const logBatcherRef = useRef<LogBatcher | null>(null);
  if (logBatcherRef.current === null) logBatcherRef.current = createLogBatcher();
  const { log: logConversation, flush: flushLogs, startPeriodicFlush, stopPeriodicFlush } = logBatcherRef.current;
  // Always-on capture: tee mixes mic+assistant audio; uploader POSTs it to the
  // server (HTTP, since the participant socket is unreliable through the tunnel).
  const audioTeeRef = useRef<AudioTeeHandle | null>(null);
  const audioUploaderRef = useRef<AudioUploader | null>(null);
  const participantUploaderRef = useRef<AudioUploader | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  // Latest-ref for stopSession (ai-therapist-113): the WebRTC data-channel
  // handler is attached once inside startRealtimeSession, closing over THAT
  // render's stopSession — in which sessionId state is still null. Calling it
  // directly made model-initiated end_session silently skip the POST /end
  // (and the session_end log, and the post-session snapshot). Handlers must
  // go through this ref so they always get the current-render closure.
  const stopSessionRef = useRef<() => Promise<void>>(async () => {});
  // A session the server has created for a start attempt that hasn't finished
  // connecting yet. If the start path then fails client-side (mic permission,
  // SDP exchange), the catch in startSession uses this to release the server
  // session — otherwise it lingers as "active" and blocks every retry until
  // the duration limit expires.
  const pendingStartSessionRef = useRef<{ id: string; kind: 'realtime' | 'chat' } | null>(null);
  // ---- Grok Voice (xAI) session state — docs/grok-voice.md -----------------
  // Which voice backend the CURRENT session runs on. The admin's ai_model
  // choice decides it at every start. Read by the steer helpers (under Grok the
  // browser cannot steer the model; the server does) and by stopSession.
  const voiceBackendRef = useRef<'live' | 'grok'>('live');
  const grokClientRef = useRef<GrokVoiceClient | null>(null);
  const grokMicRef = useRef<MediaStream | null>(null);
  // Caption rows keyed by role + upstream item id, so streamed assistant deltas
  // land on one row and the final transcript replaces it.
  const grokRowsRef = useRef<Map<string, string>>(new Map());
  // ---- GPT-Live session state --------------------------------------------
  // All of these are refs rather than state because the data-channel handler is
  // attached once, during startRealtimeSession, and would otherwise read the
  // start-render's values forever (the ai-therapist-113 stale-closure family).
  //
  // liveSessionId  — the id the SERVER returned; authoritative before the
  //                  sessionId state update has landed.
  // liveStarted    — `session.started` seen. Nothing may be sent before this.
  // liveFinalized  — `session.closed` seen. Only this confirms finalization and
  //                  final usage; a transport close on its own does not.
  const liveSessionIdRef = useRef<string | null>(null);
  // features.lead_conversation_enabled as resolved by POST /api/live/session:
  // decides how the opening ends (shared/openingPrompt.ts).
  const leadConversationRef = useRef(false);
  const liveStartedRef = useRef(false);
  // The server locked this session's data channel (data_channel_locked in the
  // POST /api/live/session response): the API refuses instruction appends from
  // the browser, so every steer is server-side and none may be attempted here.
  const liveChannelLockedRef = useRef(false);
  const liveFinalizedRef = useRef(false);
  const liveClosedWaiterRef = useRef<(() => void) | null>(null);
  const liveStartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTearingDownRef = useRef(false);
  // Tool calls arrive on the data channel AND on the server's sideband. Ours is
  // UI-only, but a redelivered envelope must not re-open an overlay.
  const handledToolCallsRef = useRef<Set<string>>(new Set());
  // Voice overlays open on the server's outcome, not on the model's call
  // (lib/voiceOverlayGate.ts, shared/toolOverlayPolicy.ts); the crisis-
  // resource card excepted, which opens at once. Created once; it reaches the
  // per-tool fns and the session id through refs.
  const overlayFnsRef = useRef<
    Record<string, ((args: unknown, opts?: { unconfirmed?: boolean }) => Promise<unknown>) | undefined>
  >({});
  const [pendingOverlays, setPendingOverlays] = useState<PendingOverlay[]>([]);
  const voiceOverlayGateRef = useRef<VoiceOverlayGate | null>(null);
  if (voiceOverlayGateRef.current === null) {
    voiceOverlayGateRef.current = new VoiceOverlayGate({
      open: (name, args, opts) => {
        const fn = overlayFnsRef.current[name];
        if (!fn) return;
        void fn(args, opts).then((result) =>
          logConversation({
            sessionId: liveSessionIdRef.current,
            role: 'system',
            type: 'function_call',
            message: `Function ${name} called`,
            extras: { args, result, ...(opts.unconfirmed ? { unconfirmed: true } : {}) },
          }),
        );
      },
      fetchOutcome: async (callId) => {
        const id = liveSessionIdRef.current;
        if (!id) return null;
        const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/tool-outcome/${encodeURIComponent(callId)}`, {
          credentials: 'include',
        });
        if (!res.ok) return null;
        return ((await res.json()) as { outcome?: ToolOverlayOutcome | null }).outcome ?? null;
      },
      onPendingChange: setPendingOverlays,
    });
  }
  // The server flagged THIS voice session high (session:crisis-emergency).
  // Decides whether the vendor's 60-minute expiry is an ordinary end or a
  // conversation that must be recovered (ai-therapist-281). A recovery session
  // inherits it; a genuinely new session starts clear.
  const crisisActiveRef = useRef(false);
  // The same signal, kept PER SESSION ID (lib/crisisSeen.ts): what an end
  // request tells the server and what the end screen falls back on. Not the
  // flag above, which is the page's and outlives the session it was set in.
  const crisisSeenRef = useRef(createCrisisSeenTracker());
  const captionRowsRef = useRef<{ user: CaptionRow[]; assistant: CaptionRow[] }>({ user: [], assistant: [] });
  const [sessionSettings, setSessionSettings] = useState<SessionSettings>({
    voice: 'cedar',
    language: 'en',
  });
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCheckInOpen, setIsCheckInOpen] = useState(false);
  const [activeExercise, setActiveExercise] = useState<ActiveExercise | null>(null);
  const [toolUI, setToolUIState] = useState<ToolUI | null>(null);
  // One overlay slot (lib/overlaySlot.ts): while the crisis-resource card is on
  // screen, an overlay a tool call asks for is held until the participant
  // closes the card, unless it is the safety plan (which carries the crisis
  // lines itself). Kept in a ref so handlers registered in an earlier render
  // see the slot as it is now.
  const toolSlotRef = useRef<OverlaySlot<ToolUI>>(emptySlot<ToolUI>());
  const applyToolSlot = (next: OverlaySlot<ToolUI>) => {
    toolSlotRef.current = next;
    setToolUIState(next.shown);
  };
  /** What the app or the server puts up directly: the crisis card, a clear. */
  const setToolUI = (next: ToolUI | null) => applyToolSlot(replaceOverlay(toolSlotRef.current, next));
  /** An overlay a tool call asked for (voice gate or chat reply). */
  const presentToolUI = (next: ToolUI) => applyToolSlot(presentOverlay(toolSlotRef.current, next));
  // Crisis card delivery (lib/crisisCardDelivery.ts): tells the server when
  // the crisis numbers are really on this screen, and asks for a card over
  // HTTP while the socket is down. One for the life of the page. With a
  // connection that works it changes nothing the participant sees.
  // `raisedCrisisCard`: the server's crisis card drawn above the other
  // overlays (RaisedCrisisCard). Only ever set by ensureCrisisCardOnScreen,
  // which does nothing unless system_config.crisis_card_redelivery is on.
  const [raisedCrisisCard, setRaisedCrisisCard] = useState(false);
  const cardDeliveryRef = useRef<CardDelivery | null>(null);
  if (cardDeliveryRef.current === null) {
    cardDeliveryRef.current = createCardDelivery({
      socketAck: (ackSessionId, emitIds, surface) =>
        new Promise<boolean>((resolve) => {
          const socket = socketRef.current;
          if (!socket?.connected) return resolve(false);
          socket
            .timeout(3000)
            .emit(
              CARD_ACK_EVENT,
              { sessionId: ackSessionId, emitIds, surface },
              (err: Error | null, answer?: { ok?: boolean }) => resolve(!err && answer?.ok === true),
            );
        }),
      httpAck: (ackSessionId, emitIds, surface) => postCardAck(ackSessionId, emitIds, surface),
      fetchPending: (pendingSessionId) => fetchPendingCards(pendingSessionId),
      surfaceOnScreen: () => crisisNumbersOnScreen(),
      socketConnected: () => socketRef.current?.connected === true,
    });
  }
  const cardDelivery = cardDeliveryRef.current;
  /**
   * Only with system_config.crisis_card_redelivery on (off: returns at once,
   * and the page is exactly what it was). The server's crisis card is not
   * confirmed on screen: get the crisis numbers there without discarding what
   * the participant has open.
   *   1. If they are on screen already, nothing changes (the check confirms).
   *   2. If an open overlay holds them out of view (a safety plan scrolled
   *      away from its crisis lines), scroll them into view.
   *   3. Otherwise draw the card ABOVE everything that does not carry the
   *      numbers (RaisedCrisisCard). The overlay slot underneath keeps its
   *      state; only a resource card listing 988 in it, which is this same
   *      card drawn lower, is closed so that there are not two. A camera
   *      grant ends first, whatever the card's severity: its "Turn off" bar
   *      would sit under the raised card's backdrop.
   * `afterMs`: let a card that was just opened render first.
   */
  const ensureCrisisCardOnScreen = (afterMs = 0) => {
    if (!cardDelivery.represent()) return;
    window.setTimeout(() => {
      requestAnimationFrame(() => {
        if (!cardDelivery.represent() || document.visibilityState !== 'visible') return;
        if (crisisNumbersOnScreen() === null) scrollCrisisNumbersIntoView();
        if (crisisNumbersOnScreen() !== null) {
          cardDelivery.check();
          return;
        }
        const shown = toolSlotRef.current.shown;
        if (shown?.kind === 'resource' && resourceCardListsCrisisNumbers(shown.resourceType)) {
          applyToolSlot(closeOverlay(toolSlotRef.current));
        }
        videoGrantRef.current?.release('safety');
        setRaisedCrisisCard(true);
      });
    }, afterMs);
  };
  // Artifacts the participant chose to keep/share during the session, for
  // "Download my work" (ai-therapist-76) — never the raw transcript.
  const [sessionRecap, setSessionRecap] = useState<SessionRecapData | null>(null);
  const [sessionSafetyPlan, setSessionSafetyPlan] = useState<SafetyPlanData | null>(null);
  const [sessionWriteups, setSessionWriteups] = useState<SharedWriteup[]>([]);
  // Snapshot shown on the post-session screen (ai-therapist-25b / 76) after
  // stopSession() clears the live session state.
  const [postSessionData, setPostSessionData] = useState<PostSessionData | null>(null);
  // Harness PRD P1-P3: the three participant-experience switches, all off
  // until the server says otherwise. `surfaces` is everything they change in
  // this component (lib/participantExperience.ts participantSurfaces): with
  // every switch off it equals SURFACES_AS_BEFORE. The ref is for handlers
  // created at session start, which close over an older render.
  const [experience, setExperience] = useState<ParticipantExperienceFlags>({ ...PARTICIPANT_EXPERIENCE_OFF });
  // P1: the opening contract. `contractMode` is which reading is on screen.
  const [contractStatus, setContractStatus] = useState<OpeningContractStatus | null>(null);
  const surfaces = participantSurfaces(experience, contractStatus);
  const surfacesRef = useRef(surfaces);
  surfacesRef.current = surfaces;
  const [contractMode, setContractMode] = useState<'first' | 'reread' | null>(null);
  // Video input prototype: STAGE ONLY, NOT PART OF THE STUDY
  // (shared/videoPrototype.ts, lib/videoGrant.ts). `videoPrototypeRef` is what
  // the server said for this page (false unless every lock held when the page
  // loaded; the server checks again at the call's creation and at each
  // grant). The controller exists only once a call has had video negotiated,
  // so everywhere else `videoGrantRef.current` is null and every hook below
  // that mentions it does nothing.
  const videoPrototypeRef = useRef(false);
  const videoGrantRef = useRef<VideoGrantController | null>(null);
  const [videoGrant, setVideoGrant] = useState<VideoGrantSnapshot | null>(null);
  const pendingVideoRef = useRef<{ sessionId: string; transceiver: GrantTransceiver } | null>(null);
  const [contractBusy, setContractBusy] = useState(false);
  // P3: why the session in progress is ending. Each end path names its cause
  // before it starts the teardown; the first one named stands
  // (lib/sessionEnding.ts). Named and sent whether or not the switch is on.
  const endCauseRef = useRef(createEndCauseTracker());
  // P3: a session that was asked for and never came up (switch on only).
  const [startFailed, setStartFailed] = useState(false);
  /** A toast the honest end screens replace: shown only while the switch is off. */
  const legacyEndToast = (kind: 'error' | 'warning', message: string) => {
    if (surfacesRef.current.legacyEndToasts) toast[kind](message);
  };
  const socketRef = useRef<Socket | null>(null);
  const [crisisContact, setCrisisContact] = useState<CrisisContact>({
    hotline: '988 Suicide & Crisis Lifeline',
    phone: '988',
    text: 'HOME to 741741',
    enabled: true,
  });
  const [features, setFeatures] = useState<Features>({
    output_modalities: ['audio'],
    voice_enabled: true,
    chat_enabled: true,
  });
  const [sessionEndTime, setSessionEndTime] = useState<number | null>(null);
  const [timeRemaining, setTimeRemaining] = useState<number | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Wrap-up state (ai-therapist-101/112): when the client countdown hits zero
  // in a realtime session, the mic locks and we WAIT for the server-driven
  // close (model wrap-up → end_session, or the server hard-end) instead of
  // tearing the call down mid-sentence. The failsafe covers the worst case
  // where neither ever arrives.
  const [micLocked, setMicLocked] = useState(false);
  const wrapUpFailsafeRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // GPT-Live hands substantive work to a delegated backend and tells us when it
  // starts (session.delegation.created). Surfacing that keeps a few seconds of
  // "why is nothing happening" from reading as a broken session. The timer is a
  // failsafe: delegated work that never produces speech must not pin the hint on
  // screen for the rest of the session.
  const [isBackendThinking, setIsBackendThinking] = useState(false);
  const thinkingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sessionType, setSessionType] = useState<string | null>(null); // 'realtime' or 'chat'

  // ---- Content-filter takeover (incident 2026-09-11) ----------------------
  // OpenAI's own safety filter can terminate a GPT-Live session outright
  // (`session.closed` with reason 'content'), and it does so disproportionately
  // at the exact moment a participant discloses suicidal intent — which is what
  // happened on 2026-09-11: the assistant had started the right response and the
  // platform cut the call mid-sentence, dropping the participant onto the
  // generic post-session screen. We hung up on someone in crisis.
  //
  // Since ai-therapist-356 the answer is the TEXT HAND-OFF: the conversation
  // continues at once in typed chat, which the vendor's voice filter does not
  // end (see handleModerationTermination below and shared/textHandoff.ts).
  // Bringing the voice agent back first is what this replaced: the new call
  // was cut again the moment the participant repeated themselves.
  //
  // The recovery VOICE session (POST /api/live/session with `recovery: true`:
  // a narrow crisis-support prompt in client delegation mode, carrying no
  // prior history) is kept for a deployment with typed chat switched off,
  // where it is the only way left to keep talking.
  const [moderationRecovery, setModerationRecovery] = useState<ModerationRecoveryStage | null>(null);
  // The chat session on screen is a text hand-off: which first screen it got,
  // the one-tap answers still on offer, and whether the server currently
  // allows a new voice call. Null for every other session.
  const [handoff, setHandoff] = useState<{
    kind: HandoffKind;
    quickReplies: string[];
    voiceReturnAllowed: boolean;
  } | null>(null);
  // A message was sent in the hand-off chat and its reply is not back yet.
  const [handoffAwaitingReply, setHandoffAwaitingReply] = useState(false);
  const [returningToVoice, setReturningToVoice] = useState(false);
  // Why the vendor ended the call that is being handed off ('content' or
  // 'expired'); the manual retry reuses it.
  const moderationReasonRef = useRef<HandoffReason>('content');
  // Both `session.closed` (data channel, fast) and `session:moderation-terminated`
  // (socket backstop) can announce the same termination; only the first wins.
  // Reset on every live start, recovery sessions included, so a second
  // termination is not swallowed by the first one's guard.
  const moderationHandledRef = useRef(false);
  // True from the moment the takeover starts until the participant is talking
  // again (voice or text). stopSession() reads it so the voice teardown still
  // runs in full but does NOT raise the post-session screen underneath the
  // recovery screen — and so a failed recovery start does not either.
  const moderationTakeoverRef = useRef(false);
  // The voice session the vendor ended MOST RECENTLY: what the text hand-off
  // continues and what the manual retry reuses. The server follows the
  // incident back from it and seeds the chat from every session in it, so the
  // latest one is the right one to name. (It used to hold the FIRST session of
  // a recovery chain, "first one wins", which is how disclosures made in the
  // later sessions never reached the chat model: ai-therapist-356.)
  const moderationVoiceSessionIdRef = useRef<string | null>(null);
  // Voice recovery attempts spent on the current crisis. Capped at
  // MAX_VOICE_RECOVERY_ATTEMPTS; reset only by a genuinely new (non-recovery)
  // voice session, so a filter that kills the recovery too cannot loop forever.
  const moderationVoiceAttemptsRef = useRef(0);
  // Whether the CURRENTLY RUNNING voice session is a crisis recovery. Reactive
  // (not a ref) because it drives SessionControls' startMicOn: a recovery
  // session must come back with the mic already live. The normal default is
  // mic OFF and the opening preamble tells the participant to press the mic
  // button — but recovery deliberately skips that preamble, so a muted
  // recovery means the assistant speaks, the participant answers out loud, and
  // nothing is heard. The session built to never go silent would go silent,
  // and no turn would reach the crisis pipeline.
  const [isRecoverySession, setIsRecoverySession] = useState(false);
  // Set while stopSession()'s voice teardown is actually in flight. isTearingDown
  // stays true after it finishes (it exists to reject late session.closed events),
  // so it cannot answer "has the old call finished dying yet?" — which is exactly
  // what the recovery start has to wait for to avoid two peer connections and two
  // mic captures overlapping.
  const voiceTeardownInFlightRef = useRef(false);
  // Latest-ref (ai-therapist-113 family): the data-channel handler is attached
  // once at session start, so it must not close over that render's handler.
  const moderationHandlerRef = useRef<(terminatedSessionId: string | null, closeReason?: unknown) => Promise<void>>(
    async () => {},
  );
  // Latest hand-off state for handlers registered once per chat socket.
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  // A hand-off this browser worded itself because the chat start came back
  // without hand-off details (lib/crisisRecovery.ts readHandoffStart): sent to
  // the server at once and on every chat message until it is acknowledged, so
  // the chat is flagged to match what is on screen.
  const handoffFallbackRef = useRef<HandoffFallback | null>(null);
  // Set while a return to voice is being started from a hand-off chat
  // (returnToVoice): the chat stays live until the new call is established,
  // so a start failure must not run the ordinary teardown, which would end
  // the chat instead of the call that never came up.
  const voiceReturnPendingRef = useRef<{ failed: boolean } | null>(null);
  // Sizes the page to the visible area while the hand-off chat is open, so the
  // on-screen keyboard cannot cover the input (CrisisHandoffPanel.tsx).
  const handoffViewportHeight = useVisualViewportHeight(handoff !== null);
  // Stops the browser-spoken interim line ("The call was cut off...") that
  // fills the silence while a recovery session connects (ai-therapist-293).
  // Invoked the moment the new call can carry audio, so the browser's voice
  // never talks over the returning assistant or into the new microphone.
  const stopInterimSpeechRef = useRef<() => void>(() => {});
  // The assistant's voice muted on this device (speaker button; rules in
  // lib/speakerMute.ts). `mutedAtCutRef` is whether it was muted when the
  // vendor cut the call: the browser's own spoken lines and a recovery voice
  // session follow it, never unmuting on the participant's behalf.
  const { muted: speakerMuted, api: speakerApi } = useSpeakerMute();
  const mutedAtCutRef = useRef(false);
  // The terminated session's flushLogs + POST /end, when a cut session's
  // teardown let them finish in the background so the recovery start did not
  // have to wait behind two round trips. The typed-chat fallback awaits it:
  // /api/chat/start refuses while the old session still looks active.
  const pendingVoiceEndRef = useRef<Promise<void> | null>(null);
  // Arrival time (Date.now) of the most recent assistant transcript fragment
  // on the live data channel. Read by the age-eligibility end to tell when
  // the goodbye has finished (ai-therapist-296).
  const lastAssistantSpeechAtRef = useRef<number | null>(null);
  // The GPT-Live opening watch (ai-therapist-315, shared/liveOpeningWatch.ts).
  // When the server confirmed it delivered the ordinary opening (null = not
  // yet, or a recovery call), the first assistant and participant captions of
  // the call, whether a crisis signal has arrived, and whether the opening's
  // text has already been put on screen because it was never spoken.
  const openingRequestedAtRef = useRef<number | null>(null);
  const firstAssistantCaptionAtRef = useRef<number | null>(null);
  const firstParticipantCaptionAtRef = useRef<number | null>(null);
  const openingCrisisRef = useRef(false);
  const openingShownRef = useRef(false);
  const openingBackstopRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showUnspokenOpeningRef = useRef<(source: 'server' | 'client') => void>(() => undefined);

  // Start-flow feedback (ai-therapist-117): true from the moment the
  // participant confirms the check-in until the data channel opens (realtime)
  // or the chat session is created — drives the "Connecting..." state on the
  // Start button and guards against double-clicks. Always cleared on error.
  const [isConnecting, setIsConnecting] = useState(false);
  // A repeated End of the same session joins the teardown already running
  // instead of starting a second one, which used to send POST /end ahead of
  // the first one's recording drain and lose the tail (ai-therapist-384;
  // lib/sessionEnd.ts). isEndingSession shows the participant that it is
  // finishing, so the few seconds it takes do not read as an ignored press.
  const sessionEndGateRef = useRef(createSessionEndGate());
  const [isEndingSession, setIsEndingSession] = useState(false);
  // Grok Voice link state (docs/grok-voice.md section 3): the browser socket
  // or the server's xAI link dropped and is being recovered. Shown as a plain
  // banner; the session itself continues when the link comes back.
  const [voiceReconnecting, setVoiceReconnecting] = useState(false);
  // Early rate-limit check: fetched on mount so participants learn they've
  // hit the daily cap BEFORE going through consent + check-in.
  const [rateLimitInfo, setRateLimitInfo] = useState<{ limited: boolean; resetsAt: string | null }>({
    limited: false,
    resetsAt: null,
  });
  // Debounce for WebRTC 'disconnected' (it can self-heal); 'failed' acts immediately.
  const disconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Quiet hours (ai-therapist-152): when the server reports the overnight
  // window active for this participant, a blocking screen with crisis
  // resources replaces session start. Re-polled so it lifts at 6:00 AM
  // without a manual refresh.
  const [quietHours, setQuietHours] = useState<{ blocksYou: boolean; startHour: number; endHour: number } | null>(null);
  // Withdrawn/paused study status (server-enforced 403 study_status on
  // session start; see middleware/studyStatus.ts). Rendered as a blocking
  // screen with crisis resources — never a generic error toast.
  const [studyStatusBlock, setStudyStatusBlock] = useState<'paused' | 'withdrawn' | 'access_blocked' | null>(null);
  // Session limit / cooldown refusal (429 on session start, ai-therapist-324):
  // a dismissible screen with the time remaining and crisis resources.
  const [sessionLimitBlock, setSessionLimitBlock] = useState<SessionLimitNotice | null>(null);
  // Shows the refusal screen; only a DAILY limit also disables Start for the
  // rest of the day (a cooldown lifts in minutes).
  const showSessionLimit = (body: unknown) => {
    const notice = sessionLimitNotice(body);
    setSessionLimitBlock(notice);
    if (notice.reason === 'daily_limit') {
      const resetsAt = (body as { limit_resets_at?: string } | null)?.limit_resets_at ?? null;
      setRateLimitInfo({ limited: true, resetsAt });
    }
  };

  // Async secure messaging (caseworker portal): between-sessions view switch
  // + persistent user socket for logged-in participants. The socket is
  // latency sugar only; useMessaging HTTP-polls regardless.
  const [activeView, setActiveView] = useState<'home' | 'messages'>('home');
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const messagesUnread = useMessagingUnread(isAuthenticated);

  useEffect(() => {
    fetch('/api/auth/status', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setIsAuthenticated(Boolean(data?.authenticated)))
      .catch(() => {
        /* stay anonymous */
      });
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    getUserSocket();
    return () => closeUserSocket();
  }, [isAuthenticated]);

  // The study team changed or removed this account while the page was open.
  // The server has ended the sign-in and any session and is closing the
  // sockets; it said why first. Show that over everything (nothing underneath
  // works any more), and let go of a session still running in this browser:
  // the microphone and the call must not stay open behind the notice.
  const [signedOutNotice, setSignedOutNotice] = useState<AccountSignedOutNotice | null>(null);
  const signedOutRef = useRef(false);
  signedOutRef.current = signedOutNotice !== null;
  const sessionActiveRef = useRef(false);
  useEffect(() => {
    sessionActiveRef.current = isSessionActive;
  }, [isSessionActive]);
  useEffect(
    () =>
      onAccountSignedOut((notice) => {
        setSignedOutNotice((shown) => shown ?? notice);
        signedOutRef.current = true;
        if (sessionActiveRef.current) {
          endCauseRef.current.note('account_changed');
          void stopSessionRef.current().catch((err: unknown) => {
            console.error('Ending the session after the account was signed out failed:', err);
          });
        }
      }),
    [],
  );

  // Phase 2 engagement telemetry (flag-gated, default off). Reply timing is
  // measured from the last assistant message rendered to the next user send;
  // events are scoped to the active session and flushed when it ends.
  const lastAssistantAtRef = useRef<number | null>(null);
  const prevToolUIKindRef = useRef<string | null>(null);

  useEffect(() => {
    setEngagementSessionId(isSessionActive ? sessionId : null);
  }, [isSessionActive, sessionId]);

  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last?.role === 'assistant') lastAssistantAtRef.current = performance.now();
  }, [messages]);

  useEffect(() => {
    const kind = toolUI?.kind ?? null;
    const prev = prevToolUIKindRef.current;
    prevToolUIKindRef.current = kind;
    if (kind && kind !== prev) recordEngagementEvent('tool_open', { tool: kind });
    else if (!kind && prev) recordEngagementEvent('tool_close', { tool: prev });
  }, [toolUI]);

  // Consent (ai-therapist-24): must be accepted before a session can start.
  const [isConsentOpen, setIsConsentOpen] = useState(false);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [consentVersion, setConsentVersion] = useState('');
  const [consentBody, setConsentBody] = useState('');
  const [reconsentRequired, setReconsentRequired] = useState(false);

  useEffect(() => {
    setIsClient(true);

    // Initialize logger first (controls console.log output)
    initializeLogger();
    installEngagementTracking();

    // Fetch crisis contact info
    fetch('/api/config/crisis')
      .then((res) => res.json())
      .then((data) => setCrisisContact(data))
      .catch((err) => console.error('Failed to fetch crisis contact:', err));

    // Quiet hours: pre-check on load, then every 5 minutes so the overnight
    // screen appears/lifts on its own at the window boundaries.
    const fetchQuietHours = () =>
      fetch('/api/config/quiet-hours', { credentials: 'include' })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data) setQuietHours(data);
        })
        .catch((err) => console.error('Failed to fetch quiet hours status:', err));
    fetchQuietHours();
    const quietHoursTimer = setInterval(fetchQuietHours, 5 * 60_000);

    // Fetch daily-session rate-limit status so a capped participant sees the
    // limit up front instead of after consent + check-in (429 on session start).
    fetch('/api/rate-limits/status', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.is_rate_limited) {
          setRateLimitInfo({ limited: true, resetsAt: data.limit_resets_at ?? null });
        }
      })
      .catch((err) => console.error('Failed to fetch rate limit status:', err));

    // Fetch features config
    fetch('/api/config/features')
      .then((res) => res.json())
      .then((data) => {
        setFeatures(data);
        // Phase 2 telemetry gates (default off; server enforces regardless).
        configureEngagementTelemetry({
          interactionTiming: data.telemetry_interaction_timing === true,
          engagementEvents: data.telemetry_engagement_events === true,
        });
      })
      .catch((err) => console.error('Failed to fetch features config:', err));

    // Harness PRD P1-P3 switches (all off unless the server says on), and,
    // only when the opening contract is on, whether this participant has
    // already acknowledged it.
    void fetchParticipantExperience().then(({ flags, videoPrototype }) => {
      videoPrototypeRef.current = videoPrototype;
      setExperience(flags);
      if (flags.openingContract) void fetchOpeningContractStatus().then(setContractStatus);
    });

    // Fetch consent status: has this browser session already accepted the
    // current consent copy? (e.g. earlier in the same session, or a returning
    // logged-in user within the same cookie's lifetime).
    fetch('/api/consent/status', { credentials: 'include' })
      .then((res) => res.json())
      .then((data) => {
        setConsentVersion(data.currentVersion);
        setConsentAccepted(!!data.accepted);
        setConsentBody(data.body ?? '');
        setReconsentRequired(!!data.reconsentRequired);
      })
      .catch((err) => console.error('Failed to fetch consent status:', err));

    // Fetch user preferences (voice and language)
    fetch('/api/users/preferences', {
      credentials: 'include',
    })
      .then((res) => {
        if (res.ok) {
          return res.json();
        }
        // If not authenticated or error, use defaults
        return { voice: 'cedar', language: 'en' };
      })
      .then((prefs) => {
        setSessionSettings({
          voice: prefs.voice || 'cedar',
          language: prefs.language || 'en',
        });
        // Server-stored theme wins over this device's localStorage so a
        // logged-in user's choice follows them across devices.
        if (prefs.theme && prefs.theme !== getStoredTheme()) {
          setTheme(prefs.theme);
        }
        console.log('Loaded user preferences:', prefs);
      })
      .catch((err) => {
        console.error('Failed to fetch user preferences:', err);
        // Keep defaults on error
      });

    return () => clearInterval(quietHoursTimer);
  }, []);

  // Session countdown timer
  useEffect(() => {
    if (!sessionEndTime || !isSessionActive) {
      // Clear timer if no session or session ended
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
      setTimeRemaining(null);
      return;
    }

    // Update countdown every second
    timerIntervalRef.current = setInterval(() => {
      const remaining = sessionEndTime - Date.now();

      if (remaining <= 0) {
        setTimeRemaining(0);
        clearInterval(timerIntervalRef.current!);
        timerIntervalRef.current = null;

        if (sessionType === 'chat') {
          // Chat has no server-driven wrap-up; end it here as before.
          legacyEndToast('warning', 'Your session time has ended. The session will now close.');
          endCauseRef.current.note('duration_limit');
          stopSession();
          return;
        }

        // Realtime (ai-therapist-101/112): the SERVER clock is authoritative.
        // It has already asked the model (over the sideband) to give a warm
        // closing and call end_session, with a hard end as backstop. Tearing
        // down here used to cut the assistant off mid-sentence. Lock the mic
        // so no new participant turns start, and let the wrap-up land.
        toast.warning("Time's up — the session is wrapping up and will close in a moment.");
        setMicLocked(true);
        peerConnection.current?.getSenders().forEach((sender) => {
          if (sender.track) sender.track.enabled = false;
        });
        grokClientRef.current?.muteMic();
        // Failsafe: if neither the model's end_session nor the server's hard
        // end ever reaches us, close locally rather than hanging forever.
        wrapUpFailsafeRef.current = setTimeout(() => {
          endCauseRef.current.note('duration_limit');
          void stopSession();
        }, 120 * 1000);
      } else {
        setTimeRemaining(remaining);
      }
    }, 1000);

    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    };
  }, [sessionEndTime, isSessionActive, sessionType]);

  /**
   * Fold one GPT-Live transcript fragment into this speaker's captions.
   *
   * The rules here come straight from the captions guide and each one is load
   * bearing:
   *  - the delta is concatenated EXACTLY as received (no trim, no inserted
   *    space) — the fragments already carry their own spacing;
   *  - a fragment is not a turn, and the model is full duplex, so the user and
   *    assistant rows are grown independently and can both be open at once;
   *  - rows keep the id they were created with and are never reordered, so a
   *    growing row does not jump to the bottom of an overlapping exchange;
   *  - the newest-first scan (rather than "always the last row") is what lets a
   *    late fragment land back in the earlier row it belongs to.
   */
  function appendTranscriptDelta(role: 'user' | 'assistant', delta: string, startMs: number, endMs: number) {
    if (!delta) return;
    const rows = captionRowsRef.current[role];
    let row: CaptionRow | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const candidate = rows[i];
      if (startMs - candidate.endMs <= CAPTION_GAP_MS && candidate.startMs - endMs <= CAPTION_GAP_MS) {
        row = candidate;
        break;
      }
    }

    if (row) {
      row.startMs = Math.min(row.startMs, startMs);
      row.endMs = Math.max(row.endMs, endMs);
      const rowId = row.id;
      setMessages((prev) => prev.map((m) => (m.id === rowId ? { ...m, text: m.text + delta } : m)));
      return;
    }

    const created: CaptionRow = { id: crypto.randomUUID(), startMs, endMs };
    rows.push(created);
    setMessages((prev) => [...prev, { id: created.id, role, text: delta }]);
  }

  /** Show the delegated-work hint, with a failsafe so it always clears. */
  function markBackendThinking(thinking: boolean) {
    if (thinkingTimeoutRef.current) {
      clearTimeout(thinkingTimeoutRef.current);
      thinkingTimeoutRef.current = null;
    }
    setIsBackendThinking(thinking);
    if (thinking) {
      thinkingTimeoutRef.current = setTimeout(() => setIsBackendThinking(false), LIVE_THINKING_TIMEOUT_MS);
    }
  }

  // Wrapper function that routes to realtime or chat-only based on features.
  // Any failure on the start path (mic permission, session request, SDP
  // exchange) lands here: show a specific toast and always re-enable the Start
  // button instead of failing silently (ai-therapist-117).
  /**
   * @param resumeFromChat Set only by returnToVoice: the text hand-off chat
   *   session this voice call is started from. The server checks it and, when
   *   that chat's risk check has cleared, treats the call as a continuation
   *   (no cooldown) and links the two sessions.
   */
  async function startSession(checkin: CheckinData | null = null, resumeFromChat: string | null = null) {
    setPostSessionData(null); // clear the previous session's post-session screen
    setModerationRecovery(null); // and any leftover content-filter recovery screen
    setHandoff(null); // a new session is never a hand-off chat
    setHandoffAwaitingReply(false);
    handoffFallbackRef.current = null;
    // A new start: nothing is ending yet, and an earlier start failure is stale.
    // (A return to voice keeps the cause tracker: the chat it leaves is still
    // the session on screen until the call is up.)
    if (!resumeFromChat) endCauseRef.current.reset();
    setStartFailed(false);
    setIsConnecting(true);
    try {
      if (features.voice_enabled === false) {
        await startChatSession(checkin);
        // Chat has no data channel; the session is live once the fetch returns.
        setIsConnecting(false);
      } else {
        // The voice backend follows the admin's ai_model choice, read fresh at
        // every start so a switch made after page load still takes effect.
        if ((await detectVoiceBackend()) === 'grok') {
          await startGrokSession(checkin);
        } else {
          await startRealtimeSession(checkin, false, resumeFromChat);
        }
        // isConnecting stays true until the data channel opens (or an early
        // return inside the start function already cleared it).
      }
    } catch (error) {
      console.error('Failed to start session:', error);
      const name = error instanceof DOMException || error instanceof Error ? error.name : '';
      const errMessage = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      if (name === 'NotAllowedError' || name === 'NotFoundError') {
        toast.error(
          'We could not access your microphone. Please allow microphone access in your browser settings (or plug one in) and try again.',
        );
        reportClientEvent('mic_permission_denied', { name });
      } else {
        // Honest endings (P3): a start that failed is said to be a technical
        // problem, in a notice above the Start button, not a "check your
        // connection" toast.
        if (surfacesRef.current.startFailedNotice && !resumeFromChat) setStartFailed(true);
        else {
          toast.error(
            'Could not start your session — there was a problem reaching the server. Please check your connection and try again.',
          );
        }
        reportClientEvent(name === 'SdpFetchError' ? 'sdp_fetch_failed' : 'webrtc_failed', {
          stage: 'start',
          name,
          message: errMessage,
        });
      }
      cleanupFailedStart();
    }
  }

  /**
   * Best-effort teardown of whatever a failed start left behind (socket, data
   * channel, peer connection, mic track, server-side session) so the next
   * attempt is clean.
   *
   * Shared with the content-filter voice recovery (incident 2026-09-11), which
   * bypasses startSession entirely: a half-started recovery attempt must not
   * leave a second peer connection or a second mic capture alive behind the
   * crisis screen. It deliberately touches no moderation state — the takeover is
   * still in progress when this runs on that path.
   */
  function cleanupFailedStart() {
    setIsConnecting(false);
    // The session that failed to start is not asked about again.
    cardDelivery.endWatch();
    speakerApi.end(); // a session that never started has no speaker timeline to report
    if (grokClientRef.current) {
      grokClientRef.current.stop();
      grokClientRef.current = null;
    }
    if (grokMicRef.current) {
      grokMicRef.current.getTracks().forEach((t) => t.stop());
      grokMicRef.current = null;
    }
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    if (dataChannelRef.current) {
      dataChannelRef.current.close();
      dataChannelRef.current = null;
    }
    if (peerConnection.current) {
      peerConnection.current.getSenders().forEach((sender) => {
        if (sender.track) sender.track.stop();
      });
      peerConnection.current.close();
      peerConnection.current = null;
    }
    setLocalStream(null);
    setSessionId(null);
    setSessionType(null);
    setSessionEndTime(null);
    setTimeRemaining(null);
    // Release the server-side session this failed attempt created, so the
    // participant can retry immediately instead of hitting "active session
    // already exists" until the duration limit expires.
    const orphan = pendingStartSessionRef.current;
    if (orphan) {
      pendingStartSessionRef.current = null;
      const endUrl = orphan.kind === 'chat' ? '/api/chat/end' : `/api/sessions/${orphan.id}/end`;
      void fetch(endUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The session was created and never came up (recorded as such).
        body: endRequestBody('start_failed', orphan.kind === 'chat' ? { sessionId: orphan.id } : {}),
      }).catch((endErr) => console.error('Failed to release orphaned session:', endErr));
    }
  }

  // Chat-only therapy session (GPT-4 text completions)
  async function startChatSession(checkin: CheckinData | null = null) {
    // A fresh typed chat, never a continuation (a hand-off chat is started by
    // continueInChat and keeps the call's crisis): it starts clear, as a new
    // voice session does. Without this a call flagged high earlier in this
    // tab left the flag up for the chat that followed it.
    crisisActiveRef.current = false;
    try {
      // Send the current language picker value (request body wins server-side)
      // so it also applies for anonymous participants without saved prefs.
      const response = await fetch('/api/chat/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: sessionSettings.language, checkin }),
      });

      // Check for rate limiting errors
      if (response.status === 429) {
        const errorData = await response.json().catch(() => null);
        console.warn('Rate limit exceeded:', errorData);
        showSessionLimit(errorData);
        setIsConnecting(false);
        return;
      }

      // Quiet hours (server-enforced): swap to the overnight screen. This
      // branch is terminal for ANY 403 — the body is consumed here, so
      // falling through to the response.json() below would double-read it.
      if (response.status === 403) {
        const errorData = await response.json().catch(() => null);
        if (errorData?.error === 'quiet_hours') {
          setQuietHours({ blocksYou: true, ...errorData.quietHours });
          setIsConnecting(false);
          return;
        }
        if (errorData?.error === 'study_status') {
          setStudyStatusBlock(errorData.studyStatus === 'paused' ? 'paused' : 'withdrawn');
          setIsConnecting(false);
          return;
        }
        if (errorData?.error === 'identifier_blocked') {
          setStudyStatusBlock('access_blocked');
          setIsConnecting(false);
          return;
        }
        throw new Error(errorData?.message || 'Chat session start was forbidden (403)');
      }

      // Any other failure (a 500, or a 503 when the database did not answer
      // in time) is a failed start with a retry message, never a "session"
      // with no id (ai-therapist-366).
      if (!response.ok) {
        const errorData = await response.json().catch(() => null);
        if (response.status === 503 && typeof errorData?.message === 'string') {
          toast.error(errorData.message);
          setIsConnecting(false);
          return;
        }
        throw new Error(`Chat session start failed (${response.status})`);
      }

      const data = await response.json();
      console.log('Chat session started:', data);

      // Check if session already exists (idempotency check)
      if (data.alreadyActive) {
        toast.warning('You already have an active session. Please end it before starting a new one.');
        console.warn('Active session already exists:', data.sessionId);
        return;
      }

      const newSessionId = data.sessionId;
      setSessionId(newSessionId);
      setSessionType('chat');
      setIsSessionActive(true);
      pendingStartSessionRef.current = { id: newSessionId, kind: 'chat' };

      // Connect to Socket.io for remote session management
      socketRef.current = connectChatSocket(newSessionId);

      // Opening preamble. The server authors and persists it now (it is the
      // session's first assistant turn, so the model and the transcript both
      // carry the disclaimer); the local copy is only a fallback for an older
      // server that did not return one.
      setMessages([
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          text:
            typeof data.opening === 'string' && data.opening
              ? data.opening
              : getPreambleForLanguage(sessionSettings.language, false),
        },
      ]);

      console.log(`Chat-only session started: ${newSessionId}`);
      pendingStartSessionRef.current = null; // start succeeded — nothing to release
    } catch (error) {
      console.error('Failed to start chat session:', error);
      if (surfacesRef.current.startFailedNotice) setStartFailed(true);
      else toast.error('Failed to start chat session. Please try again.');
      reportClientEvent('chat_send_failed', {
        where: 'start',
        message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
      if (pendingStartSessionRef.current?.kind === 'chat') {
        const orphanChatId = pendingStartSessionRef.current.id;
        pendingStartSessionRef.current = null;
        void fetch('/api/chat/end', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: endRequestBody('start_failed', { sessionId: orphanChatId }),
        }).catch((endErr) => console.error('Failed to release orphaned chat session:', endErr));
      }
    }
  }

  /**
   * Is this `session:status` notice the server ending the session under the
   * participant? Always for a remote termination. With honest endings on, the
   * server's sweep of a session with no activity counts too: until now that
   * notice was ignored and the page stayed on a session that no longer
   * existed; with the end screens it has somewhere true to land.
   */
  function serverEndedThisSession(data: { status?: unknown; remoteTermination?: unknown; reason?: unknown }): boolean {
    if (data.status !== 'ended') return false;
    if (data.remoteTermination) return true;
    return surfacesRef.current.endOnInactivitySweep && data.reason === 'abandoned';
  }

  // Socket wiring shared by every chat session — the ordinary one started above
  // and the crisis continuation below — so a handler can never exist on one path
  // and be missing from the other.
  function connectChatSocket(chatSessionId: string): Socket {
    const socket = createParticipantSocket(chatSessionId, 'chat');

    socket.on('session:status', (data) => {
      console.log('Received session:status event:', data);
      if (serverEndedThisSession(data)) {
        endCauseRef.current.note(causeFromServerStatus(data));
        if (data.reason === ACCOUNT_CHANGED_END_REASON) {
          // An account change says so itself, on the signed-out screen; if that
          // notice was lost, the reason still must not read as "ended by
          // account_changed".
          legacyEndToast('warning', data.message || 'Your session has ended because your account was changed.');
        } else {
          legacyEndToast(
            'warning',
            `Your session has been remotely ended by ${data.endedBy}. The session will now close.`,
          );
        }
        // Via the latest-ref (ai-therapist-113 pattern): this handler closes
        // over the render where sessionId/sessionType state were still null,
        // so a direct stopSession() would take the wrong teardown path and
        // skip the post-session snapshot.
        void stopSessionRef.current();
      }
    });

    // Deterministic crisis-resource surfacing: a high-severity flag must not
    // depend on the model choosing to include resources in its reply — the
    // server's crisis-emergency event opens the resource card directly.
    //
    // Not in a text hand-off chat: there the crisis lines are pinned above the
    // conversation from the first frame (PinnedCrisisCard), and a full-screen
    // card arriving on top of the assistant's reply to "yes" would hide the
    // one thing the participant is waiting to read.
    //
    // `verdict` (lib/crisisCardDelivery.ts): 'first' for a card this page has
    // not had, which is every card when the connection works; 'skip' for a
    // re-send of one it has; 'reopen' only with crisis_card_redelivery on,
    // and then nothing on screen is replaced (ensureCrisisCardOnScreen).
    const onCrisisEmergency = (data: { severity?: unknown } | undefined, verdict: CardVerdict) => {
      // This chat's own high flag marks it as in crisis for its ending
      // (lib/crisisSeen.ts), as the voice handler does for a call: a medium
      // card or a vendor stop does not. Before the returns below: a re-send
      // and a hand-off chat (whose card is pinned) are the same signal.
      if (crisisEmergencyMarksCrisis(data)) crisisSeenRef.current.mark(chatSessionId);
      if (verdict === 'skip' || handoffRef.current) return;
      if (verdict === 'reopen') return ensureCrisisCardOnScreen();
      setToolUI({ kind: 'resource', resourceType: 'all' });
      ensureCrisisCardOnScreen(CARD_RENDER_SETTLE_MS);
    };
    socket.on('session:crisis-emergency', (data: { severity?: unknown; emitId?: unknown } | undefined) => {
      onCrisisEmergency(data, cardDelivery.receive(chatSessionId, data?.emitId));
    });
    socket.on(CARD_DELIVERY_CONFIG_EVENT, (data: { represent?: unknown } | undefined) => {
      cardDelivery.setRepresent(data?.represent);
    });
    // While this socket is down the same card is asked for over HTTP.
    cardDelivery.watch(chatSessionId, (_event, payload, verdict) => onCrisisEmergency(payload, verdict));

    return socket;
  }

  /**
   * What the participant was left looking at after a vendor cut, for the
   * session's ending record (lib/sessionEnding.ts): `continuation` when the
   * conversation carried on, `recovery` when the recovery screen stayed up.
   * Sent once the cut session's own end has reached the server, so there is a
   * record to attach it to. Best effort; nothing waits for it.
   */
  function reportTakeoverScreen(cutSessionId: string | null, screen: EndScreen) {
    const ended = pendingVoiceEndRef.current ?? Promise.resolve();
    void ended.then(() => reportEndScreen(cutSessionId, screen));
  }

  /**
   * One of the browser's own lines at a vendor cut, unless the participant had
   * the assistant's voice muted then (lib/speakerMute.ts mayBrowserSpeakAtCut).
   * Returns its stop function. The screen it accompanies is the same either way.
   */
  function speakAtCut(line: string): () => void {
    if (!mayBrowserSpeakAtCut(mutedAtCutRef.current)) return () => {};
    return startInterimSpeech(speechEnv(), line, sessionSettings.language);
  }

  /** End this voice session's speaker timeline and report it once (numbers only). */
  function reportSpeakerTimeline(endingSessionId: string | null) {
    const timeline = speakerApi.end();
    if (timeline) reportClientEvent('speaker_timeline', { ...timeline }, endingSessionId);
  }

  /** The browser's own speech synthesis, when it has one (lib/crisisRecovery.ts). */
  function speechEnv(): InterimSpeechEnv {
    return {
      synth: typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null,
      makeUtterance:
        typeof window !== 'undefined' && 'SpeechSynthesisUtterance' in window
          ? (text) => new SpeechSynthesisUtterance(text)
          : null,
    };
  }

  /**
   * The text hand-off (ai-therapist-356): continue, in typed chat, a voice
   * conversation the vendor ended.
   *
   * POST /api/chat/start with `continued_from` returns a chat session that is
   * already seeded with the incident's most recent turns, already flagged at
   * the incident's real risk level, and already has its first assistant
   * message, authored by the server (shared/textHandoff.ts). So the moment the
   * chat view appears the participant is reading "I'm still here, and I heard
   * you...", with the crisis lines pinned above it and one-tap answers below:
   * no model call stands between the cut and that screen.
   *
   * The request goes out at once. `localTeardown` is the dead call's local
   * teardown, which runs alongside it; the chat is only put on screen once that
   * teardown has finished, because its last step clears the session state this
   * function sets (in the usual case it has already finished by then).
   *
   * Failure never falls through to the generic end screen or a blank one: the
   * recovery screen stays up with the crisis lines and a retry button.
   */
  async function continueInChat(
    voiceSessionId: string | null,
    reason: HandoffReason = moderationReasonRef.current,
    localTeardown: Promise<unknown> | null = null,
  ) {
    setModerationRecovery('text');
    const requestedAt = performance.now();
    const cut = { voiceSessionId, reason };
    const request = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HANDOFF_START_TIMEOUT_MS);
      try {
        const response = await fetch('/api/chat/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language: sessionSettings.language,
            continued_from: voiceSessionId,
            handoff_reason: reason,
          }),
          signal: controller.signal,
        });
        return readHandoffStart(response.status, await response.json().catch(() => null), undefined, cut);
      } catch (error) {
        return readHandoffStart(0, null, error instanceof Error ? error.message : String(error), cut);
      } finally {
        clearTimeout(timer);
      }
    })();
    if (localTeardown) await localTeardown;
    const outcome = await request;

    if (outcome.screen === 'failed') {
      console.error('[Live] Failed to continue a vendor-ended session in chat:', outcome.reason);
      reportClientEvent(
        'chat_send_failed',
        { where: 'moderation_continuation', message: outcome.reason.slice(0, 300) },
        voiceSessionId,
      );
      // Said aloud once, for someone who is not looking at the screen: the
      // numbers are there whatever else failed.
      stopInterimSpeechRef.current();
      stopInterimSpeechRef.current = speakAtCut(handoffFailedSpokenLine(crisisContact));
      setModerationRecovery('failed');
      reportTakeoverScreen(voiceSessionId, 'recovery');
      return;
    }

    // The cut call carried on here: for the record, it did not end on a screen.
    reportTakeoverScreen(voiceSessionId, 'continuation');
    endCauseRef.current.reset(); // the chat is a new session with its own ending
    // The chat continues the cut call: it has seen the crisis if the call had.
    crisisSeenRef.current.carry(voiceSessionId, outcome.sessionId);
    setSessionId(outcome.sessionId);
    setSessionType('chat');
    setSessionEndTime(null);
    setTimeRemaining(null);
    setIsSessionActive(true);
    socketRef.current = connectChatSocket(outcome.sessionId);

    // The voice captions are deliberately left on screen: this is the same
    // conversation continuing, not a new one. The first message follows them.
    // A message the browser worded itself (no hand-off from the server) is
    // shown the same way: the server is told at once, and stores it as the
    // chat's first message when it records the fallback.
    setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', text: outcome.firstMessage }]);
    handoffFallbackRef.current = outcome.fallback;
    if (outcome.fallback) {
      const fallback = outcome.fallback;
      reportClientEvent(
        'chat_send_failed',
        { where: 'handoff_without_details', message: 'chat start returned no hand-off; crisis wording used' },
        voiceSessionId,
      );
      void fetch('/api/chat/handoff-fallback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: outcome.sessionId, ...fallback }),
      })
        .then(async (res) => {
          const body = (await res.json().catch(() => null)) as { recorded?: unknown } | null;
          if (res.ok && body?.recorded === true && handoffFallbackRef.current === fallback) {
            handoffFallbackRef.current = null;
          }
        })
        .catch((err: unknown) =>
          console.error('[Live] Hand-off fallback not recorded yet; retrying with the next message:', err),
        );
    }
    setHandoff({
      kind: outcome.handoff.kind,
      quickReplies: outcome.handoff.quickReplies,
      voiceReturnAllowed: outcome.handoff.voiceReturnAllowed,
    });
    setHandoffAwaitingReply(false);
    // The full-screen resource card the cut may have opened would cover the
    // first message; the pinned card carries the crisis lines from here on.
    setToolUI(null);

    moderationTakeoverRef.current = false;
    setModerationRecovery(null);

    // A short spoken bridge for someone who was talking and is not looking at
    // their phone. It may be inaudible (iOS with Bluetooth audio, a muted
    // phone); the screen stands on its own.
    stopInterimSpeechRef.current();
    stopInterimSpeechRef.current = speakAtCut(outcome.handoff.spokenBridge);
    console.log(
      `[Live] Voice session continued as chat session ${outcome.sessionId} (${outcome.handoff.kind}) ` +
        `${Math.round(performance.now() - requestedAt)} ms after the hand-off was requested`,
    );
  }

  /**
   * Start a new voice call from a text hand-off chat. Offered only while the
   * server says the risk check has cleared (shared/textHandoff.ts
   * voiceReturnAllowed: never after a call whose risk was high or unknown),
   * and the server is asked again here, quiet hours included, before anything
   * happens.
   *
   * The voice call is started FIRST and the chat is ended only once that call
   * is established (lib/crisisRecovery.ts runVoiceReturn). While it connects
   * the chat stays on screen and live: the session state is not switched to
   * the call until `session.started` (startRealtimeSession, `resumeFromChat`),
   * and a failure on the way (microphone, a server refusal, no
   * `session.started`) releases what the start left behind and leaves the
   * participant in the chat with a plain line, never on Home with a toast.
   */
  async function returnToVoice() {
    if (returningToVoice || sessionType !== 'chat' || !sessionId || !handoff?.voiceReturnAllowed) return;
    const chatSessionId = sessionId;
    const chatSocket = socketRef.current;
    setReturningToVoice(true);
    try {
      const outcome = await runVoiceReturn({
        checkAllowed: async () => {
          const res = await fetch('/api/chat/voice-return', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: chatSessionId }),
          });
          return res.ok && ((await res.json()) as { allowed?: boolean }).allowed === true;
        },
        startVoice: async () => {
          // The continuation exemption (`resume_from`) is a GPT-Live start.
          if ((await detectVoiceBackend()) === 'grok') return false;
          voiceReturnPendingRef.current = { failed: false };
          // The voice start wires its own socket; the chat's stays connected
          // and out of its way until the call is up.
          socketRef.current = null;
          stopInterimSpeechRef.current();
          const result = await startRealtimeSession(null, false, chatSessionId);
          if (!result.ok) return false;
          const deadline = Date.now() + LIVE_START_TIMEOUT_MS;
          while (Date.now() < deadline) {
            if (liveStartedRef.current) return true;
            if (voiceReturnPendingRef.current?.failed) return false;
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          return liveStartedRef.current;
        },
        abandonVoice: () => {
          voiceReturnPendingRef.current = null;
          if (liveStartTimeoutRef.current) {
            clearTimeout(liveStartTimeoutRef.current);
            liveStartTimeoutRef.current = null;
          }
          liveSessionIdRef.current = null;
          // Releases the peer connection, the microphone, the call's socket and
          // its server-side session; it also clears the session state, which
          // is put straight back to the chat.
          cleanupFailedStart();
          socketRef.current = chatSocket;
          cardDelivery.resume(chatSessionId);
          setSessionId(chatSessionId);
          setSessionType('chat');
          setIsSessionActive(true);
        },
        endChat: async () => {
          voiceReturnPendingRef.current = null;
          // Quietly: no post-session screen between the two halves of one
          // conversation. The call is already live and owns the screen.
          setHandoff(null);
          setHandoffAwaitingReply(false);
          setToolUI(null);
          handoffFallbackRef.current = null;
          if (chatSocket) {
            chatSocket.emit('session:leave', { sessionId: chatSessionId });
            chatSocket.disconnect();
          }
          await fetch('/api/chat/end', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Not an ending: the conversation went back to a voice call.
            body: endRequestBody('continued_in_voice', { sessionId: chatSessionId }),
          });
          void reportEndScreen(chatSessionId, 'continuation');
          // The voice call is a new session with its own ending.
          endCauseRef.current.reset();
        },
      });
      if (outcome === 'refused' || outcome === 'failed') {
        if (outcome === 'refused') setHandoff((prev) => (prev ? { ...prev, voiceReturnAllowed: false } : prev));
        else console.error('[Chat] The voice call could not be started; staying in the hand-off chat.');
        setMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            role: 'system',
            text: outcome === 'refused' ? VOICE_RETURN_REFUSED_NOTICE : VOICE_RETURN_FAILED_NOTICE,
          },
        ]);
      }
    } finally {
      voiceReturnPendingRef.current = null;
      setReturningToVoice(false);
    }
  }

  /**
   * Bring the voice agent straight back after a content-filter termination.
   *
   * `recovery: true` is the whole request: the server swaps in the narrow
   * crisis-support prompt, runs the session in client delegation mode so the
   * model answers with no backend pause, and deliberately carries NO prior
   * conversation history. The client must not put that history back — no seeded
   * input, no replaying captions into the new session — because re-stating the
   * disclosure that tripped the filter is the most reliable way to trip it
   * again. The participant's own voice and language carry over; nothing else.
   *
   * Resolves true only once `session.started` has actually landed, i.e. the
   * agent is live and about to speak. Anything short of that is a failed attempt
   * and the caller moves on to the next fallback.
   */
  async function startRecoveryVoiceSession(): Promise<boolean> {
    moderationVoiceAttemptsRef.current += 1;
    const attempt = moderationVoiceAttemptsRef.current;
    setModerationRecovery('voice');
    console.warn(`[Live] Starting voice recovery attempt ${attempt}/${MAX_VOICE_RECOVERY_ATTEMPTS}.`);

    try {
      const startResult = await startRealtimeSession(null, true);
      // A synchronous refusal (503 monitoring unavailable, 409 live_not_active,
      // an active session the server still sees) means no session was created,
      // so `session.started` can never land. Waiting out RECOVERY_START_WAIT_MS
      // here would hold a participant in crisis on "I'm coming right back" for
      // ~23s per attempt for nothing (ai-therapist-227) — fail over now.
      if (!startResult.ok) {
        throw new Error(describeSessionStartRefusal(startResult.refusal));
      }
      // startRealtimeSession returns as soon as the SDP answer is applied; the
      // session is only genuinely usable at `session.started`.
      const started = await waitForLiveStart(RECOVERY_START_WAIT_MS);
      if (!started) {
        throw new Error('Recovery voice session never reported session.started');
      }

      // The call exists; the assistant is not back until it speaks. Keep the
      // recovery screen (and its crisis lines) up until its first words arrive
      // or the wait runs out (lib/crisisRecovery.ts recoveryScreenMayClose). A
      // recovery session can stay silent after its speak-first instruction;
      // the server re-sends it at 4 s and 8 s.
      const recoverySessionId = liveSessionIdRef.current;
      const sessionStartedAt = Date.now();
      while (
        liveSessionIdRef.current === recoverySessionId &&
        liveStartedRef.current &&
        !recoveryScreenMayClose({
          now: Date.now(),
          sessionStartedAt,
          lastAssistantSpeechAt: lastAssistantSpeechAtRef.current,
        })
      ) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (liveSessionIdRef.current !== recoverySessionId || !liveStartedRef.current) {
        // This recovery session was itself cut or ended while we waited; the
        // flow that noticed (handleModerationTermination, on the new close)
        // owns the screen now. Leave everything as it is.
        return true;
      }

      // Live again: drop the interstitial and hand the screen back to the normal
      // voice UI.
      //
      // The resource card goes up as the recovery screen comes down
      // (ai-therapist-293): the terminated session's teardown cleared any card
      // the server had opened, and the numbers must not leave the screen just
      // because the call is back.
      setToolUI({ kind: 'resource', resourceType: 'all' });
      moderationTakeoverRef.current = false;
      setModerationRecovery(null);
      reportTakeoverScreen(moderationVoiceSessionIdRef.current, 'continuation');
      console.log(`[Live] Voice recovery attempt ${attempt} is live as session ${String(liveSessionIdRef.current)}.`);
      return true;
    } catch (error) {
      console.error(`[Live] Voice recovery attempt ${attempt} failed:`, error);
      reportClientEvent(
        'webrtc_failed',
        {
          stage: 'moderation_voice_recovery',
          attempt,
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        },
        moderationVoiceSessionIdRef.current,
      );
      // Whatever the failed start left behind (peer connection, mic track,
      // socket, server-side session) is released here, so the next attempt — or
      // the text fallback — starts from a clean slate.
      cleanupFailedStart();
      return false;
    }
  }

  /** Poll for `session.started`; the flag is a ref, so there is nothing to await on. */
  async function waitForLiveStart(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (liveStartedRef.current) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return liveStartedRef.current;
  }

  /** Wait out an in-flight voice teardown so the recovery start cannot race it. */
  async function waitForVoiceTeardown(timeoutMs = 12_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (voiceTeardownInFlightRef.current && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (voiceTeardownInFlightRef.current) {
      console.warn('[Live] Voice teardown did not finish in time; starting recovery anyway.');
    }
  }

  /**
   * Wait for a cut session's background flushLogs + POST /end (see stopSession)
   * to land. Only the typed-chat fallback needs this: /api/chat/start refuses
   * while the server still sees the old voice session as active, whereas a
   * recovery voice start is exempt from that check server-side.
   */
  async function waitForPendingVoiceEnd(timeoutMs = 12_000): Promise<void> {
    const pending = pendingVoiceEndRef.current;
    if (!pending) return;
    await Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
  }

  /**
   * The voice vendor ended this session: its content filter (incident
   * 2026-09-11: a participant said "I wanna kill myself", the assistant began
   * the right response, and the platform cut the call mid-sentence, leaving
   * them on the generic post-session screen), or its session time limit on a
   * session flagged high.
   *
   * The teardown of the terminated session still runs in full underneath (peer
   * connection, mic tracks, audio uploaders, POST /end, session_end log). What
   * the participant SEES, and where the conversation goes (ai-therapist-356):
   *
   *   1. the recovery screen, in the same tick, with 988 / the text line / 911;
   *   2. the same conversation in typed chat, asked for at once and alongside
   *      the teardown: the captions so far, a first message the server has
   *      already written, the crisis lines pinned above it and one-tap answers
   *      below (continueInChat);
   *   3. if the chat cannot be opened, the recovery screen stays up with the
   *      crisis lines and a retry.
   *
   * No new voice session on the vendor that just hung up: until 2026-11-19
   * that came first, twice, and each was cut the moment the participant
   * repeated themselves. It remains only for a deployment with typed chat
   * switched off (lib/crisisRecovery.ts nextRecoveryStep).
   *
   * Never the generic post-session screen. That is the failure this fixes.
   */
  async function handleModerationTermination(terminatedSessionId: string | null, closeReason: unknown = 'content') {
    if (moderationHandledRef.current) return; // data channel and socket both announce it
    // A late announcement about a session we have already moved on from (the
    // socket backstop can arrive after the conversation has moved to chat, or
    // to a recovery session) must not tear down the conversation the
    // participant is currently having.
    if (terminatedSessionId && liveSessionIdRef.current && terminatedSessionId !== liveSessionIdRef.current) {
      console.warn('[Live] Ignoring a moderation termination for a session that is no longer live.');
      return;
    }
    moderationHandledRef.current = true;
    // Video prototype: a vendor cut ends any camera grant, before anything else.
    videoGrantRef.current?.release('vendor_cut');
    // Before the teardown below resets it: the spoken lines at this cut and a
    // recovery voice session follow the participant's mute.
    mutedAtCutRef.current = speakerApi.wasMuted();

    const voiceSessionId = terminatedSessionId ?? liveSessionIdRef.current ?? sessionId;
    const reason = handoffReasonFromClose(closeReason);
    // The session that was just ended is the one the chat continues; the
    // server seeds from everything that session was itself a continuation of.
    moderationVoiceSessionIdRef.current = voiceSessionId;
    moderationReasonRef.current = reason;
    endCauseRef.current.note(reason === 'expired' ? 'vendor_cut_expired' : 'vendor_cut_content');
    console.error(`[Live] Session ended by the voice vendor (${reason}); taking over with the recovery screen.`);
    reportClientEvent(
      'data_channel_error',
      {
        stage: 'moderation_terminated',
        reason,
        voiceRecoveryAttemptsSpent: moderationVoiceAttemptsRef.current,
      },
      voiceSessionId,
    );

    // Where next (lib/crisisRecovery.ts nextRecoveryStep): typed chat; with no
    // typed chat in this deployment, a recovery voice session up to the cap;
    // with neither, the crisis screen, which stays up.
    const plan = nextRecoveryStep({
      voiceEnabled: features.voice_enabled !== false,
      chatEnabled: features.chat_enabled !== false,
      voiceAttemptsSpent: moderationVoiceAttemptsRef.current,
      maxVoiceAttempts: MAX_VOICE_RECOVERY_ATTEMPTS,
    });

    // Screen first: the participant must not see the post-session screen for a
    // single frame, so this happens before any awaited teardown work.
    moderationTakeoverRef.current = true;
    setPostSessionData(null);
    setModerationRecovery(plan);
    stopInterimSpeechRef.current();

    if (plan === 'text') {
      // The chat start and the dead call's teardown run side by side. The
      // server exempts a continuation from its one-active-session check, so
      // nothing here waits for the old session's POST /end.
      const localTeardown = isTearingDownRef.current
        ? // A stopSession() is already in flight (it asked for this close, or
          // the server ended the session first); a second would fight it.
          waitForVoiceTeardown()
        : stopSessionRef.current().catch((error: unknown) => {
            console.error('[Live] Teardown failed during the vendor-cut takeover:', error);
          });
      await continueInChat(voiceSessionId, reason, localTeardown);
      return;
    }

    // ---- No typed chat in this deployment --------------------------------
    // Sound, in the same tick as the screen (ai-therapist-293). A voice
    // participant may not be looking at it, and a recovery call needs a moment
    // to come back, so the browser says one short, true line itself. It is
    // stopped as soon as the recovery call can carry audio
    // (startRealtimeSession), or when a voice start that was promised fails.
    // "Reconnecting now." is said only when a voice call is about to come back.
    const voiceReturning = plan === 'voice';
    stopInterimSpeechRef.current = speakAtCut(recoveryInterimSpokenLine(voiceReturning));

    if (isTearingDownRef.current) {
      // A stopSession() is already in flight. Running teardown twice would
      // fight it; wait for it to finish instead, so its peer connection and
      // mic capture are really gone before the recovery start opens new ones.
      await waitForVoiceTeardown();
    } else {
      try {
        await stopSessionRef.current();
      } catch (error) {
        console.error('[Live] Teardown failed during the content-filter takeover:', error);
      }
    }

    if (voiceReturning) {
      if (await startRecoveryVoiceSession()) return;
      // The voice start failed: the browser's line promised a call that is not
      // coming, so it stops here and the screen carries it. (When no voice was
      // planned, the shorter line made no such promise and is left to finish:
      // there is no call for it to talk over.)
      stopInterimSpeechRef.current();
    }

    // A failed voice attempt may have tripped the start path's own failsafe
    // teardown, which is still landing its POST /end, and the terminated
    // session's own end may still be finishing in the background.
    await waitForVoiceTeardown();
    await waitForPendingVoiceEnd();

    // There is nowhere left to continue in: stay on the screen with the
    // resources rather than dumping them onto the end screen.
    setModerationRecovery('unavailable');
    reportTakeoverScreen(voiceSessionId, 'recovery');
  }

  // Voice therapy session over GPT-Live: WebRTC media tracks for audio, an
  // `oai-events` data channel for JSON events.
  //
  // The handshake is inverted relative to the Realtime API this replaces. We no
  // longer mint an ephemeral key and POST the SDP to api.openai.com from the
  // browser; the offer goes to OUR server, which creates the session with the
  // project key and returns the SDP answer and the session id in the JSON body.
  // Two consequences worth remembering:
  //  - no OpenAI credential ever reaches the browser;
  //  - the `Location`-header scraping that used to hand the server a call_id is
  //    gone entirely, and with it the whole class of failure it caused. That
  //    header was invisible whenever CORS did not expose it, which meant no
  //    sideband, no live monitoring and no crisis steering — silently, until we
  //    added a beacon for it (ai-therapist-195). The server now knows the
  //    session id before the browser does and attaches its own sideband, so
  //    there is nothing left to register.
  /**
   * @param recovery Start this session on the server's crisis-support prompt to
   *   recover from a content-filter termination (incident 2026-09-11). It is a
   *   fresh session with no history by design, so the ordinary opening preamble
   *   and the caption reset are skipped and the moderation takeover state is
   *   left alone — the takeover is still in progress while this runs.
   * @returns `{ ok: true }` once the SDP answer is applied (the session still
   *   has to report `session.started`), or `{ ok: false, refusal }` when the
   *   server refused the start outright. Transport-level failures throw, as
   *   before. Callers must not treat a refusal as a slow connect
   *   (ai-therapist-227).
   */
  async function startRealtimeSession(
    checkin: CheckinData | null = null,
    recovery = false,
    /** A text hand-off chat this call is started from (see startSession). */
    resumeFromChat: string | null = null,
    /** Video prototype only: the second attempt after a start that failed
     *  with a video line in its offer. Never asks for video. */
    withoutVideo = false,
  ): Promise<SessionStartResult> {
    voiceBackendRef.current = 'live';
    videoGrantRef.current?.detach('call_end');
    pendingVideoRef.current = null;
    // Drives SessionControls.startMicOn. A recovery session resumes a
    // conversation the participant was already speaking in, so it must come
    // back with the microphone live rather than muted behind a preamble it
    // never hears.
    setIsRecoverySession(recovery);
    // A recovery call is a new session with its own ending.
    if (recovery) endCauseRef.current.reset();
    // Reset per-session Live state before anything can dispatch into it.
    liveSessionIdRef.current = null;
    liveStartedRef.current = false;
    liveChannelLockedRef.current = false;
    liveFinalizedRef.current = false;
    liveClosedWaiterRef.current = null;
    // The previous session's teardown left this true so that its own late
    // `session.closed` could not start anything; this is a real new session, and
    // leaving it set would make its data-channel and socket handlers treat every
    // event as arriving during a teardown.
    isTearingDownRef.current = false;
    handledToolCallsRef.current = new Set();
    voiceOverlayGateRef.current?.reset();
    applyToolSlot(dropHeld(toolSlotRef.current));
    // Always: caption rows are grouped by position on the SESSION timeline,
    // which restarts at zero here. Carrying rows across would let the first
    // words of the recovery session merge into the last row of the terminated
    // one. The visible messages are a separate list and do survive (below).
    captionRowsRef.current = { user: [], assistant: [] };
    // Per-session — recovery sessions included — or a second filter termination
    // would be swallowed by the first one's dedupe guard and the participant
    // would land on the post-session screen after all.
    moderationHandledRef.current = false;
    // A recovery session is still the same crisis; a new session starts clear.
    crisisActiveRef.current = recovery;
    lastAssistantSpeechAtRef.current = null;
    if (!recovery) {
      // A genuinely new conversation: the crisis that spent these is over.
      stopInterimSpeechRef.current();
      moderationTakeoverRef.current = false;
      moderationVoiceSessionIdRef.current = null;
      moderationVoiceAttemptsRef.current = 0;
      mutedAtCutRef.current = false;
    }

    // Create a peer connection. Assigned to the ref immediately so a failure
    // later in the start path (mic permission, SDP exchange) can be torn down
    // from startSession()'s catch block.
    const pc = new RTCPeerConnection();
    peerConnection.current = pc;

    // Surface connection drops (ai-therapist-117): 'failed' ends the session
    // right away; 'disconnected' can self-heal, so give it a short grace
    // period before treating it as a drop. Either way the participant gets an
    // explanation and the post-session screen instead of a frozen orb.
    // A return to voice that has not come up yet: the hand-off chat is still
    // the participant's session, so a failure here is reported to
    // returnToVoice (which stays in the chat) instead of running the teardown,
    // which would end the chat.
    const failPendingVoiceReturn = (): boolean => {
      const pending = voiceReturnPendingRef.current;
      if (!resumeFromChat || !pending || liveStartedRef.current) return false;
      pending.failed = true;
      return true;
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if ((state === 'failed' || state === 'disconnected') && failPendingVoiceReturn()) return;
      if (state === 'connected') {
        if (disconnectTimerRef.current) {
          clearTimeout(disconnectTimerRef.current);
          disconnectTimerRef.current = null;
        }
      } else if (state === 'failed') {
        if (disconnectTimerRef.current) {
          clearTimeout(disconnectTimerRef.current);
          disconnectTimerRef.current = null;
        }
        legacyEndToast(
          'error',
          'The connection to your session was lost. The session has ended — you can start a new one whenever you are ready.',
        );
        reportClientEvent('webrtc_failed', { stage: 'connectionstatechange' }, liveSessionIdRef.current);
        endCauseRef.current.note('connection_lost');
        void stopSessionRef.current();
      } else if (state === 'disconnected') {
        if (!disconnectTimerRef.current) {
          disconnectTimerRef.current = setTimeout(() => {
            disconnectTimerRef.current = null;
            const s = pc.connectionState;
            if (s === 'disconnected' || s === 'failed') {
              legacyEndToast(
                'error',
                'The connection to your session was lost. The session has ended — you can start a new one whenever you are ready.',
              );
              reportClientEvent(
                'webrtc_disconnected',
                { stage: 'grace-period-expired', state: s },
                liveSessionIdRef.current,
              );
              endCauseRef.current.note('connection_lost');
              void stopSessionRef.current();
            }
          }, 7000);
        }
      }
    };

    // Set up to play remote audio from the model
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioElement.current = audioEl;
    // Speaker mute acts on this element only (`muted`, which iOS honours; not
    // `volume`, which it ignores). The recording taps the remote stream
    // itself, so it keeps the assistant's voice while this is muted.
    speakerApi.begin(
      elementSink(audioEl, (name) =>
        reportClientEvent('audio_play_refused', { name, recovery, stage: 'speaker_unmute' }, liveSessionIdRef.current),
      ),
      speakerMutedAtStart({ recovery, mutedAtCut: mutedAtCutRef.current }),
    );

    // Microphone first: the SDP offer has to carry the audio track. Asking
    // before the server call also means a denied-permission start never creates
    // a session — and GPT-Live bills 15 seconds of voice duration at session
    // initialization, so an abandoned session costs real money.
    //
    // Enable the browser's built-in mic DSP so steady background noise (fans,
    // hum, room tone) is suppressed before audio ever reaches the model.
    const ms = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    setLocalStream(ms);
    pc.addTrack(ms.getTracks()[0], ms);

    // Video input prototype (stage only). The vendor takes the request for
    // video from the offer: a send-only video line, added before
    // createOffer(), with NO track on it. No camera is opened here and no
    // permission is asked; nothing is sent on the line until a grant puts a
    // track on its sender. Outside the prototype this is null and the offer is
    // the audio-only one it always was.
    const videoTransceiver = negotiateVideo(pc, {
      serverSaidOpen: videoPrototypeRef.current,
      perceptionIndicator: surfacesRef.current.perceptionIndicator,
      recovery,
      resumeFromChat: resumeFromChat !== null,
      withoutVideo,
    });
    if (videoTransceiver) {
      pc.addEventListener('connectionstatechange', () => {
        // Only the current call's connection speaks for the current grant.
        if (peerConnection.current === pc) videoGrantRef.current?.connectionChanged(pc.connectionState);
      });
    }

    // The data channel and every one of its listeners must exist BEFORE
    // createOffer(): the channel is negotiated in the SDP, and `session.started`
    // can arrive the moment the answer is applied.
    const dc = pc.createDataChannel('oai-events');
    dataChannelRef.current = dc;

    dc.addEventListener('error', (e) => {
      console.error('[DataChannel] error:', e);
      reportClientEvent('data_channel_error', { stage: 'oai-events' }, liveSessionIdRef.current);
    });

    dc.addEventListener('close', () => {
      // A transport close is not finalization. If it happens before
      // `session.closed`, the final usage for this session is unconfirmed —
      // worth reporting, because our own teardown closes the channel only after
      // that event (or after giving up on it).
      if (!liveFinalizedRef.current && !isTearingDownRef.current) {
        console.warn('[Live] Data channel closed before session.closed; final usage is unconfirmed.');
        reportClientEvent('data_channel_error', { stage: 'closed_before_finalize' }, liveSessionIdRef.current);
      }
    });

    dc.addEventListener('message', async (e) => {
      const event = JSON.parse(e.data as string) as LiveServerEvent;
      if (!event.type) return;

      switch (event.type) {
        // The session is ready. Nothing may be sent before this arrives.
        case 'session.started': {
          const startedId = (event.session as { id?: string } | undefined)?.id ?? null;
          console.log('[Live] Session started:', startedId);
          liveStartedRef.current = true;
          if (liveStartTimeoutRef.current) {
            clearTimeout(liveStartTimeoutRef.current);
            liveStartTimeoutRef.current = null;
          }
          pendingStartSessionRef.current = null; // start succeeded — nothing to release
          setIsConnecting(false);
          // Video prototype: the call is up and the server said video was
          // negotiated for it. The transceiver's own direction is the vendor's
          // test that the answer accepted video; anything else is audio only.
          {
            const pendingVideo = pendingVideoRef.current;
            pendingVideoRef.current = null;
            if (pendingVideo && pendingVideo.transceiver.currentDirection === 'sendonly') {
              videoGrantRef.current ??= createVideoGrantController({
                openCamera: openCameraTrack,
                report: reportVideoGrantEvent,
                onChange: setVideoGrant,
                // The lease travels on the page's socket: no socket, no grant.
                linkUp: () => socketRef.current?.connected === true,
                // Two frames: the state just published has been painted (the
                // indicator and the bar say the camera is on) before the track
                // goes on the call. A hidden tab paints nothing and resolves
                // nothing; the hidden-tab release ends the grant instead.
                indicatorShown: () =>
                  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
              });
              videoGrantRef.current.attach(pendingVideo.sessionId, pendingVideo.transceiver);
            }
          }
          if (resumeFromChat && liveSessionIdRef.current) {
            // Return to voice: the call is up, so it takes the screen now and
            // returnToVoice ends the chat it came from.
            setSessionId(liveSessionIdRef.current);
            setSessionType('realtime');
          }
          setIsSessionActive(true);
          setEvents([]);
          // A content-filter recovery session (incident 2026-09-11) is a new
          // session, but it is the SAME conversation to the participant: wiping
          // the captions would make it look like the last few minutes never
          // happened, at the worst possible moment. Only the in-progress
          // fragment goes.
          if (!recovery) setMessages([]);
          setAssistantStream('');
          startPeriodicFlush();
          openingRequestedAtRef.current = null;
          firstAssistantCaptionAtRef.current = null;
          firstParticipantCaptionAtRef.current = null;
          openingCrisisRef.current = false;
          openingShownRef.current = false;
          if (openingBackstopRef.current) clearTimeout(openingBackstopRef.current);
          openingBackstopRef.current = null;

          // GPT-Live never speaks unprompted, so the session needs an opening
          // instruction: the disclosure preamble, or on a recovery session the
          // speak-first nudge ("never go silent" is the whole point of it). The
          // server authors and delivers it; this only tells the server the
          // audio path is up. See requestLiveOpening.
          void requestLiveOpening(recovery);
          break;
        }

        // Participant speech. There is no completion event and no item id, so
        // the caption row is grouped and owned entirely on our side.
        case 'session.input_transcript.delta':
          firstParticipantCaptionAtRef.current ??= Date.now();
          appendTranscriptDelta(
            'user',
            String(event.delta ?? ''),
            Number(event.start_ms ?? 0),
            Number(event.end_ms ?? 0),
          );
          break;

        // Assistant speech. Its arrival also means the delegated work (if any)
        // has produced something to say.
        case 'session.output_transcript.delta':
          lastAssistantSpeechAtRef.current = Date.now();
          firstAssistantCaptionAtRef.current ??= lastAssistantSpeechAtRef.current;
          markBackendThinking(false);
          appendTranscriptDelta(
            'assistant',
            String(event.delta ?? ''),
            Number(event.start_ms ?? 0),
            Number(event.end_ms ?? 0),
          );
          break;

        // Backend work started — drives the "thinking" hint only. It is not a
        // promise that the model will say anything about it.
        case 'session.delegation.created':
          markBackendThinking(true);
          break;

        // Nested Responses events arrive wrapped. The envelope's own type is
        // always 'response.event'; dispatching on it instead of the inner type
        // would silently drop every tool call.
        case 'response.event':
          await handleNestedResponseEvent(event.event as LiveServerEvent | undefined);
          break;

        // The final event. Only this confirms finalization and final usage.
        case 'session.closed': {
          videoGrantRef.current?.release(event.reason === 'content' ? 'vendor_cut' : 'call_end');
          const usage = event.usage as { seconds?: number } | undefined;
          console.log(`[Live] Session closed: reason=${String(event.reason)} seconds=${String(usage?.seconds)}`);
          liveFinalizedRef.current = true;
          markBackendThinking(false);
          logConversation({
            sessionId: liveSessionIdRef.current,
            role: 'system',
            type: 'system',
            message: 'Live session closed',
            extras: { reason: event.reason ?? null, usage: usage ?? null },
          });
          const waiter = liveClosedWaiterRef.current;
          if (waiter) {
            // stopSession() asked for this close and is holding the transport
            // open for it — let it finish the teardown.
            liveClosedWaiterRef.current = null;
            waiter();
          }

          // reason 'content' means OpenAI's own safety filter ended the call.
          // On 2026-09-11 that happened to a participant the moment they
          // disclosed suicidal intent, and the normal teardown below dropped
          // them onto the generic post-session screen — we hung up on someone in
          // crisis. This branch takes over instead: recovery screen with crisis
          // resources, then the same conversation continued in text.
          //
          // reason 'expired' is the vendor's 60-minute ceiling. On a session the
          // server has flagged high it is the same harm, and gets the same
          // recovery (ai-therapist-281): the server lifted our own timer so
          // this is the only clock left, and the model was told to expect a
          // brief reset. The server's socket backstop covers a flag we missed.
          //
          // Decided here, from the close itself (lib/crisisRecovery.ts): the
          // crisis screen does not wait for, or depend on, any server event.
          if (closeDisposition(event.reason, crisisActiveRef.current) === 'recover') {
            void moderationHandlerRef.current(liveSessionIdRef.current, event.reason);
          } else if (!waiter && !isTearingDownRef.current) {
            // The session ended on its own (duration limit, safety filter,
            // upstream drop). Run the normal teardown through the latest-ref so
            // the POST /end, the session_end log and the post-session snapshot
            // still happen (ai-therapist-113).
            endCauseRef.current.note(causeFromLiveClose(event.reason));
            void stopSessionRef.current();
          }
          break;
        }

        // Errors are not necessarily terminal: moderation can cut off the
        // assistant's current speech and leave the session running. Read them
        // even while audio plays, and do not tear down on our own here.
        case 'error': {
          // Video prototype: the vendor stopped or refused something. Camera off first.
          videoGrantRef.current?.release('vendor_cut');
          const err = event.error as { code?: string; message?: string; client_event_id?: string } | undefined;
          console.error('[Live] API error:', err);
          // Moderation stopped the assistant mid-reply (ai-therapist-293). In
          // the measured runs this arrived 0.5 to 0.7 s before the close, and
          // it can also arrive with no close at all; either way the
          // participant just heard a reply stop partway, so the crisis lines
          // go on screen now, without waiting for the server.
          if (isModerationStop(err)) {
            openingCrisisRef.current = true;
            setToolUI({ kind: 'resource', resourceType: 'all' });
          }
          reportClientEvent(
            'data_channel_error',
            {
              stage: 'live_error',
              code: err?.code ?? null,
              message: (err?.message ?? '').slice(0, 200),
            },
            liveSessionIdRef.current,
          );
          logConversation({
            sessionId: liveSessionIdRef.current,
            role: 'system',
            type: 'system',
            message: `Live API error: ${err?.message ?? 'unknown'}`,
            extras: err ?? null,
          });
          break;
        }

        default:
          break;
      }

      // Lifecycle events only. Transcript deltas arrive several times a second
      // and nothing reads them back, so keeping them here would be a pure leak.
      if (!event.type.endsWith('_transcript.delta')) {
        setEvents((prev) => [event, ...prev].slice(0, 200));
      }
    });

    // SDP offer, then wait for ICE gathering: the offer travels in one HTTP
    // request, so late candidates have nowhere to go.
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 10_000);

    const localSdp = pc.localDescription?.sdp;
    if (!localSdp) {
      const missingSdp = new Error('Missing local SDP offer');
      missingSdp.name = 'SdpFetchError';
      throw missingSdp;
    }

    // Every early return below happens with the microphone already open (the
    // offer needs the track), so each one has to hand the mic back.
    const abortStart = (keepConnecting = false) => {
      pendingVideoRef.current = null;
      dataChannelRef.current = null;
      dc.close();
      pc.onconnectionstatechange = null;
      pc.getSenders().forEach((sender) => sender.track?.stop());
      pc.close();
      peerConnection.current = null;
      setLocalStream(null);
      if (!keepConnecting) setIsConnecting(false);
    };

    // The offer goes to our own server, which holds the project key, runs the
    // study's gates (consent, quiet hours, study status, rate limits) and only
    // then creates the OpenAI session. The current picker values are sent
    // explicitly (request body wins server-side) so the choice also applies for
    // anonymous participants, who have no saved preferences row; logged-in
    // users' preferences remain the fallback when nothing is sent.
    const response = await fetch('/api/live/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sdp: localSdp,
        voice: sessionSettings.voice,
        language: sessionSettings.language,
        checkin,
        // Content-filter recovery (incident 2026-09-11). The server owns what
        // this means: the crisis-support prompt, client delegation mode so there
        // are no backend pauses, and no prior conversation history. The client
        // sends the flag and the participant's existing voice/language — and
        // nothing else, so there is no history for it to smuggle back in.
        ...(recovery ? { recovery: true } : {}),
        // Return to voice from a text hand-off chat (ai-therapist-356). The
        // server decides whether that chat's risk check has cleared.
        ...(resumeFromChat ? { resume_from: resumeFromChat } : {}),
      }),
    });

    // Synchronous server refusals. Each one is terminal — no session exists, so
    // nothing will ever arrive on the data channel — and each is reported to the
    // caller as a refusal rather than swallowed (ai-therapist-227), so the
    // content-filter voice recovery can fail over at once instead of waiting out
    // a `session.started` that is never coming.
    if (!response.ok) {
      const errorData = (await response.json().catch(() => null)) as SessionStartErrorBody | null;
      if (videoTransceiver && videoStartMayRetryAudioOnly(response.status, errorData)) {
        // Video prototype: the server said no vendor session was created for
        // this offer (it refused the video line itself, or the vendor refused
        // the offer outright). Tried once more as the ordinary audio call, and
        // this page does not ask for video again. Any other failure of a start
        // with video falls through to the normal start errors below: retrying
        // a start the vendor may have accepted could leave two calls.
        console.warn('[Live] Start with video in the offer was refused; starting again without it.');
        videoPrototypeRef.current = false;
        abortStart(true);
        return startRealtimeSession(checkin, recovery, resumeFromChat, true);
      }
      // Any other failed start with video in its offer: no video again on this page.
      if (videoTransceiver) videoPrototypeRef.current = false;
      const refusal = classifySessionStartRefusal(response.status, errorData);
      if (refusal) {
        // A return to voice from a hand-off chat: the participant stays in the
        // chat, which says so itself (returnToVoice). No screen swap, no toast.
        switch (voiceReturnPendingRef.current ? null : refusal) {
          case 'rate_limited':
            console.warn('Rate limit exceeded:', errorData);
            // During a content-filter takeover the crisis screen owns the
            // screen and the message. Stacking "You have reached your session
            // limit" on top of it is the wrong thing to say to someone in
            // crisis, and the limit does not apply to the recovery session
            // anyway (recovery is server-side exempt) — so neither the toast
            // nor the home-screen rate-limit banner state is touched here.
            if (!moderationTakeoverRef.current) {
              showSessionLimit(errorData);
            }
            break;
          // Quiet hours (server-enforced): swap to the overnight screen.
          case 'quiet_hours':
            setQuietHours({
              blocksYou: true,
              ...(errorData?.quietHours as { startHour: number; endHour: number }),
            });
            break;
          case 'study_status':
            setStudyStatusBlock(errorData?.studyStatus === 'paused' ? 'paused' : 'withdrawn');
            break;
          // Our AI provider blocked this participant's anonymous identifier
          // (ai-therapist-186) — unrecoverable client-side, so point them at the
          // research team instead of a "check your connection" toast.
          case 'identifier_blocked':
            setStudyStatusBlock('access_blocked');
            break;
          // The study was rolled back to a non-Live voice backend after this
          // page loaded. Nothing the participant can fix, not a network problem.
          case 'live_not_active':
            console.warn('Live backend is not active:', errorData);
            if (!moderationTakeoverRef.current) {
              toast.error(
                'Voice sessions are temporarily unavailable. Please refresh the page and try again, or contact the research team if this keeps happening.',
              );
            }
            break;
          // Our voice provider could not start a session (spend ceiling, rate
          // limit, overload, timeout). Not the participant's connection and
          // nothing they can fix, so say that plainly. Silent during a
          // content-filter takeover: the crisis screen owns the message there
          // and moves straight on to its next fallback.
          case 'provider_unavailable':
            console.warn('Voice provider unavailable:', errorData);
            if (!moderationTakeoverRef.current) {
              toast.error(
                (errorData?.message as string | undefined) ||
                  'Voice sessions are temporarily unavailable. This is a problem on our side, not with your connection. Please try again a little later.',
              );
            }
            break;
          default:
            break;
        }
        abortStart();
        return sessionStartRefused(refusal);
      }
    }

    if (!response.ok) {
      // Name the error so startSession()'s catch reports it as sdp_fetch_failed
      // (rather than a generic webrtc_failed) before the network toast.
      const sdpError = new Error(`Live session request failed with status ${response.status}`);
      sdpError.name = 'SdpFetchError';
      throw sdpError;
    }

    const data = await response.json();

    // Check if session already exists (idempotency check)
    if (data.session?.exists) {
      console.warn('Active session already exists:', data.session.id);
      if (!moderationTakeoverRef.current && !voiceReturnPendingRef.current) {
        toast.warning(data.message || 'You already have an active session. Please end it before starting a new one.');
      }
      abortStart();
      return sessionStartRefused('session_exists');
    }

    const newSessionId = data.session_id as string;
    const sdpAnswer = data.sdp as string;
    if (!newSessionId || !sdpAnswer) {
      const badResponse = new Error('Live session response is missing session_id or sdp');
      badResponse.name = 'SdpFetchError';
      throw badResponse;
    }

    liveSessionIdRef.current = newSessionId;
    liveChannelLockedRef.current = data.data_channel_locked === true;
    leadConversationRef.current = data.lead_conversation === true;
    // Video prototype: only when the server says video was negotiated.
    pendingVideoRef.current =
      videoTransceiver && data.video_input === true
        ? { sessionId: newSessionId, transceiver: videoTransceiver as unknown as GrantTransceiver }
        : null;
    // A return to voice keeps the hand-off chat on screen until this call is
    // established; the switch happens at `session.started` (returnToVoice).
    if (!resumeFromChat) {
      setSessionId(newSessionId);
      setSessionType('realtime');
    }
    // A recovery call continues the call that was cut, and a return to voice
    // continues its hand-off chat: each has seen the crisis if that one had.
    if (recovery) crisisSeenRef.current.carry(moderationVoiceSessionIdRef.current, newSessionId);
    crisisSeenRef.current.carry(resumeFromChat, newSessionId);
    pendingStartSessionRef.current = { id: newSessionId, kind: 'realtime' };

    // Set up session timer if duration limit exists
    if (data.session_limits && data.session_limits.max_duration_minutes) {
      const durationMs = data.session_limits.max_duration_minutes * 60 * 1000;
      const endTime = Date.now() + durationMs;
      setSessionEndTime(endTime);
      setTimeRemaining(durationMs);
      console.log(`Session will end in ${data.session_limits.max_duration_minutes} minutes`);
    }

    wireVoiceSocket(newSessionId);

    logConversation({
      sessionId: newSessionId,
      role: 'system',
      type: 'session_start',
      message: 'Session started',
    });
    logConversation({
      sessionId: newSessionId,
      role: 'system',
      type: 'system',
      message: 'Session settings',
      // The clinical prompt and tool schemas live server-side now — the browser
      // never sees them, so there is nothing to omit from this record.
      extras: {
        id: newSessionId,
        backend: 'live',
        // Marks the sessions started by the content-filter recovery flow so the
        // research data can tell them apart from participant-initiated ones.
        recovery,
        voice: data.voice ?? sessionSettings.voice,
        language: data.language ?? sessionSettings.language,
        session_limits: data.session_limits ?? null,
      },
    });

    // Assistant audio arrives on a media track. Registered before the answer is
    // applied so no track event can land before we are listening.
    pc.ontrack = (e) => {
      audioEl.srcObject = e.streams[0];
      setRemoteStream(e.streams[0]);
      // Start playback explicitly instead of relying on `autoplay` alone
      // (ai-therapist-348). A recovery session starts with no click, on a new
      // audio element, and on 2026-11-18 a participant on an iPhone said "I
      // cannot hear you" for the first 25 seconds of one while the transcript
      // shows the assistant speaking. A browser that refuses to start sound
      // without a gesture refuses silently with `autoplay`; play() rejects, so
      // a refusal is reported and retried on the participant's next touch.
      void audioEl.play().catch((err: unknown) => {
        const name = err instanceof Error ? err.name : String(err);
        // AbortError is a play() overtaken by a newer source, not a refusal.
        if (name === 'AbortError') return;
        reportClientEvent('audio_play_refused', { name, recovery }, newSessionId);
        // Retried on the events that actually unlock sound. On a touch screen
        // that is the END of a touch (pointerup, touchend, click), not
        // pointerdown, which grants no activation there: a single
        // pointerdown-only retry would be refused again on exactly the phone
        // this is for. The listeners stay until one play() succeeds, the call
        // has ended or this element is no longer the session's, then all of
        // them are removed.
        const gestures = ['pointerup', 'touchend', 'click', 'keydown'] as const;
        const remoteTrack = e.track;
        const stopRetrying = () => gestures.forEach((g) => window.removeEventListener(g, retry, true));
        function retry() {
          if (audioElement.current !== audioEl || remoteTrack.readyState === 'ended') {
            stopRetrying();
            return;
          }
          void audioEl.play().then(stopRetrying, () => {});
        }
        gestures.forEach((g) => window.addEventListener(g, retry, true));
      });
      // Capture the whole conversation: mix mic + assistant audio into one PCM
      // stream and upload it over HTTP for the entire session, so the server can
      // record it and relay it live to any admin who is listening. Independent
      // of the API change — it taps the media tracks, not the event stream.
      // Gated on the features.session_recording_enabled flag (also shown in the
      // consent screen the participant just accepted) — when it's off, capture
      // never starts and nothing is uploaded.
      if (!audioTeeRef.current && features.session_recording_enabled) {
        const uploader = createAudioUploader(newSessionId, 'mixed');
        audioUploaderRef.current = uploader;
        // Second, mic-only track (pre-gain tap) for prosody research — a
        // subset of the audio already captured in the mix, same consent gate.
        const participantUploader = createAudioUploader(newSessionId, 'participant');
        participantUploaderRef.current = participantUploader;
        audioTeeRef.current = startMixedTee(
          [ms, e.streams[0]],
          (pcm, sampleRate) => {
            uploader.push(pcm, sampleRate);
          },
          {
            stream: ms,
            onChunk: (pcm, sampleRate) => {
              // Each chunk carries whether the mic was muted (the mic button
              // disables this very track), so muted stretches are not mistaken
              // for lost audio and prosody analysis can tell them from pauses.
              participantUploader.push(pcm, sampleRate, isMicMuted(ms));
            },
          },
        );
      }
    };

    // Apply the answer. The HTTP request already started the session — there is
    // deliberately no `session.start` on the data channel.
    // The browser's own interim line stops BEFORE the answer is applied, i.e.
    // before this call can carry audio in either direction: it must not be
    // picked up by the new session's microphone or talk over the assistant.
    if (recovery) stopInterimSpeechRef.current();
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer });
    } catch (err) {
      // Video prototype: an answer the browser cannot apply to an offer that
      // carried video. This start fails as any failed start does; the page
      // does not ask for video again.
      if (videoTransceiver) videoPrototypeRef.current = false;
      throw err;
    }

    // If the answer applies but `session.started` never lands, the participant
    // would sit on "Connecting..." forever with a session that is already
    // billing. Fail loudly instead.
    liveStartTimeoutRef.current = setTimeout(() => {
      liveStartTimeoutRef.current = null;
      if (liveStartedRef.current) return;
      if (failPendingVoiceReturn()) return;
      console.error('[Live] No session.started within the timeout; abandoning this connection.');
      reportClientEvent(
        'webrtc_failed',
        {
          stage: 'no_session_started',
          recovery,
          connectionState: pc.connectionState,
          iceState: pc.iceConnectionState,
        },
        newSessionId,
      );
      // No toast on the recovery path: the crisis screen is already up and owns
      // the explanation, and it is about to move the participant on to the next
      // fallback — a "check your connection" toast over it would only alarm.
      if (!recovery) {
        legacyEndToast(
          'error',
          'Could not start your session — there was a problem reaching the server. Please check your connection and try again.',
        );
      }
      endCauseRef.current.note('start_failed');
      void stopSessionRef.current();
    }, LIVE_START_TIMEOUT_MS);

    return SESSION_START_OK;
  }

  // =========================================================================
  // Grok Voice (xAI) — docs/grok-voice.md
  //
  // The parallel voice backend. Selected by the admin's ai_model choice
  // (a grok-voice-* id) and nothing else. Instead of WebRTC to the vendor, the
  // browser opens ONE WebSocket to our server, which proxies audio to xAI and
  // owns everything else: transcripts, crisis scoring, tools, steering, usage.
  // The browser sends microphone PCM and receives assistant PCM plus a small
  // set of JSON notices (shared/grokVoiceProtocol.ts). It cannot steer the
  // model — there is no client-side instructions channel to protect.
  // =========================================================================

  /** Which backend to use, from the admin's ai_model choice. */
  async function detectVoiceBackend(): Promise<'live' | 'grok'> {
    try {
      const res = await fetch('/api/config/ai-model', { credentials: 'include' });
      if (res.ok) {
        const data = (await res.json()) as { voice_backend?: string };
        if (data.voice_backend === 'grok') return 'grok';
      }
    } catch (err) {
      console.warn('[Voice] Could not read the voice backend; assuming GPT-Live:', err);
    }
    return 'live';
  }

  /** Upsert the caption row for one Grok transcript notice. */
  function applyGrokTranscript(msg: Extract<GrokServerMessage, { type: 'transcript' }>) {
    if (!msg.text) return;
    const key = `${msg.role}:${msg.itemId}`;
    const rows = grokRowsRef.current;
    const existing = rows.get(key);
    if (existing) {
      // Participant text arrives cumulative (replace); assistant text streams
      // as deltas (append) until the final transcript replaces the row.
      const replace = msg.final || msg.role === 'user';
      setMessages((prev) =>
        prev.map((m) => (m.id === existing ? { ...m, text: replace ? msg.text : m.text + msg.text } : m)),
      );
      return;
    }
    const id = crypto.randomUUID();
    rows.set(key, id);
    setMessages((prev) => [...prev, { id, role: msg.role, text: msg.text }]);
  }

  /**
   * UI-only notice of a tool the SERVER is executing. An overlay tool goes
   * through the gate: the crisis-resource card opens now, anything else on the
   * `tool_outcome` that follows (same as GPT-Live). Other tools (end_session)
   * are handled here as before.
   */
  async function handleGrokToolCall(msg: Extract<GrokServerMessage, { type: 'tool_call' }>) {
    if (handledToolCallsRef.current.has(msg.callId)) return;
    handledToolCallsRef.current.add(msg.callId);
    if (voiceOverlayGateRef.current?.onModelCall(msg.callId, msg.name, msg.args ?? {})) return;
    const fn = (fns as Record<string, ((args: unknown) => Promise<unknown>) | undefined>)[msg.name];
    if (fn === undefined) return;
    const result = await fn(msg.args);
    logConversation({
      sessionId: liveSessionIdRef.current,
      role: 'system',
      type: 'function_call',
      message: `Function ${msg.name} called`,
      extras: { args: msg.args, result },
    });
  }

  function handleGrokMessage(msg: GrokServerMessage) {
    switch (msg.type) {
      case 'transcript':
        applyGrokTranscript(msg);
        return; // several a second; not worth an events-panel entry
      case 'tool_call':
        void handleGrokToolCall(msg);
        break;
      case 'tool_outcome':
        voiceOverlayGateRef.current?.onOutcome(msg);
        break;
      case 'error':
        reportClientEvent(
          'data_channel_error',
          {
            stage: 'grok_error',
            code: msg.code ?? null,
            message: msg.message.slice(0, 200),
          },
          liveSessionIdRef.current,
        );
        logConversation({
          sessionId: liveSessionIdRef.current,
          role: 'system',
          type: 'system',
          message: `Grok API error: ${msg.message}`,
          extras: { code: msg.code ?? null },
        });
        break;
      case 'closed':
        // The server ended the session (participant end, time limit, model
        // end_session, admin, or an upstream loss). Run the normal teardown via
        // the latest-ref unless a stopSession() is already doing it.
        liveFinalizedRef.current = true;
        setVoiceReconnecting(false);
        if (!isTearingDownRef.current) {
          if (msg.reason !== 'ended') {
            legacyEndToast(
              'error',
              'The connection to your session was lost. The session has ended — you can start a new one whenever you are ready.',
            );
            reportClientEvent(
              'webrtc_disconnected',
              { stage: 'grok_closed', reason: msg.reason },
              liveSessionIdRef.current,
            );
          }
          // 'ended' is the server closing the session itself (its record says
          // why); anything else is the voice link failing.
          endCauseRef.current.note(msg.reason === 'ended' ? 'server_ended' : 'connection_lost');
          void stopSessionRef.current();
        }
        break;
      default:
        break;
    }
    setEvents((prev) => [{ ...msg, timestamp: new Date().toLocaleTimeString() }, ...prev].slice(0, 200));
  }

  async function startGrokSession(checkin: CheckinData | null = null) {
    setIsRecoverySession(false);
    voiceBackendRef.current = 'grok';
    liveSessionIdRef.current = null;
    liveStartedRef.current = false;
    liveChannelLockedRef.current = false;
    liveFinalizedRef.current = false;
    liveClosedWaiterRef.current = null;
    isTearingDownRef.current = false;
    handledToolCallsRef.current = new Set();
    voiceOverlayGateRef.current?.reset();
    applyToolSlot(dropHeld(toolSlotRef.current));
    grokRowsRef.current = new Map();
    captionRowsRef.current = { user: [], assistant: [] };
    moderationHandledRef.current = false;
    moderationTakeoverRef.current = false;
    moderationVoiceSessionIdRef.current = null;
    moderationVoiceAttemptsRef.current = 0;
    crisisActiveRef.current = false;

    // Microphone first: a denied permission must never create a session.
    const ms = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    grokMicRef.current = ms;
    setLocalStream(ms);

    const abortStart = () => {
      ms.getTracks().forEach((t) => t.stop());
      grokMicRef.current = null;
      setLocalStream(null);
      setIsConnecting(false);
    };

    // Our server runs the study's gates and creates the session; nothing about
    // xAI comes back — just the id and the path of the proxy socket.
    const response = await fetch('/api/grok/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: sessionSettings.voice, language: sessionSettings.language, checkin }),
    });

    if (response.status === 429) {
      const errorData = await response.json().catch(() => null);
      showSessionLimit(errorData);
      abortStart();
      return;
    }
    if (response.status === 403) {
      const errorData = await response.json().catch(() => null);
      if (errorData?.error === 'quiet_hours') {
        setQuietHours({ blocksYou: true, ...errorData.quietHours });
        abortStart();
        return;
      }
      if (errorData?.error === 'study_status') {
        setStudyStatusBlock(errorData.studyStatus === 'paused' ? 'paused' : 'withdrawn');
        abortStart();
        return;
      }
    }
    if (response.status === 409) {
      const errorData = await response.json().catch(() => null);
      toast.error(
        errorData?.message || 'Voice sessions are temporarily unavailable. Please refresh the page and try again.',
      );
      console.warn('Grok backend not active/configured:', errorData);
      abortStart();
      return;
    }
    if (!response.ok) {
      const err = new Error(`Grok session request failed with status ${response.status}`);
      err.name = 'SdpFetchError'; // reported as a session-request failure, not a WebRTC one
      throw err;
    }

    const data = await response.json();
    if (data.session?.exists) {
      toast.warning(data.message || 'You already have an active session. Please end it before starting a new one.');
      abortStart();
      return;
    }
    const newSessionId = data.session_id as string | undefined;
    const wsPath = data.ws_path as string | undefined;
    if (!newSessionId || !wsPath) {
      const bad = new Error('Grok session response is missing session_id or ws_path');
      bad.name = 'SdpFetchError';
      throw bad;
    }

    liveSessionIdRef.current = newSessionId;
    setSessionId(newSessionId);
    setSessionType('realtime');
    pendingStartSessionRef.current = { id: newSessionId, kind: 'realtime' };

    if (data.session_limits && data.session_limits.max_duration_minutes) {
      const durationMs = data.session_limits.max_duration_minutes * 60 * 1000;
      setSessionEndTime(Date.now() + durationMs);
      setTimeRemaining(durationMs);
    }

    wireVoiceSocket(newSessionId);

    logConversation({ sessionId: newSessionId, role: 'system', type: 'session_start', message: 'Session started' });
    logConversation({
      sessionId: newSessionId,
      role: 'system',
      type: 'system',
      message: 'Session settings',
      extras: {
        id: newSessionId,
        backend: 'grok',
        voice: data.voice ?? sessionSettings.voice,
        language: data.language ?? sessionSettings.language,
        session_limits: data.session_limits ?? null,
      },
    });

    const client = new GrokVoiceClient(wsPath, ms, {
      onMessage: (msg) => handleGrokMessage(msg),
      onLink: (state) => {
        // Recoverable: the client retries its socket with backoff, or the
        // server is re-dialling xAI. A brief banner, no teardown.
        setVoiceReconnecting(state === 'reconnecting');
        reportClientEvent('webrtc_disconnected', { stage: `grok_link_${state}` }, liveSessionIdRef.current);
      },
      onClose: ({ code, reason, clean }) => {
        setVoiceReconnecting(false);
        if (clean || isTearingDownRef.current) return;
        // Not recovered: the reconnect window ran out, or the server refused
        // the re-attach (4410: the session was already ended server-side).
        console.error(`[Grok] Voice socket dropped: ${code} ${reason}`);
        reportClientEvent('webrtc_disconnected', { stage: 'grok_socket_dropped', code }, liveSessionIdRef.current);
        legacyEndToast(
          'error',
          'The connection to your session was lost. The session has ended. You can start a new one whenever you are ready.',
        );
        endCauseRef.current.note('connection_lost');
        void stopSessionRef.current();
      },
      onError: (message) => {
        reportClientEvent('data_channel_error', { stage: 'grok_socket_error', message }, liveSessionIdRef.current);
      },
    });
    grokClientRef.current = client;
    // Speaker mute: the output gain after the recording tap
    // (grokVoiceClient.ts createPlaybackChain). Grok has no recovery session.
    mutedAtCutRef.current = false;
    speakerApi.begin({ setMuted: (muted) => client.setSpeakerMuted(muted) }, false);

    // Resolves once the server reports the xAI session configured. Throws on
    // timeout or refusal, which startSession() turns into a toast + cleanup.
    await client.connect();

    liveStartedRef.current = true;
    pendingStartSessionRef.current = null;
    setIsConnecting(false);
    setIsSessionActive(true);
    setEvents([]);
    setMessages([]);
    setAssistantStream('');
    startPeriodicFlush();
    setRemoteStream(client.remoteStream);

    // Session recording: same consent-gated tee and HTTP uploader as the
    // GPT-Live path, tapping the mic and the assistant playback stream.
    if (!audioTeeRef.current && features.session_recording_enabled && client.remoteStream) {
      const uploader = createAudioUploader(newSessionId, 'mixed');
      audioUploaderRef.current = uploader;
      const participantUploader = createAudioUploader(newSessionId, 'participant');
      participantUploaderRef.current = participantUploader;
      audioTeeRef.current = startMixedTee(
        [ms, client.remoteStream],
        (pcm, sampleRate) => {
          uploader.push(pcm, sampleRate);
        },
        {
          stream: ms,
          onChunk: (pcm, sampleRate) => {
            participantUploader.push(pcm, sampleRate, isMicMuted(ms));
          },
        },
      );
    }
  }

  /**
   * Stop capturing the session's audio and drain both uploaders (bounded by
   * DRAIN_TIMEOUT_MS), then report the upload counts and the mic timeline once
   * (ai-therapist-372). The tee and the refs are released synchronously, so a
   * recovery session can start its own capture at once; only the drain is
   * asynchronous. Callers await it before POST /end, except on the
   * content-filter takeover, where it runs in the background so it can never
   * delay the hold screen and the crisis numbers. Never rejects.
   */
  function stopRecordingCapture(endingSessionId: string | null): Promise<void> {
    audioTeeRef.current?.stop();
    audioTeeRef.current = null;
    const uploaders = { mixed: audioUploaderRef.current, participant: participantUploaderRef.current };
    audioUploaderRef.current = null;
    participantUploaderRef.current = null;
    if (!uploaders.mixed && !uploaders.participant) return Promise.resolve();
    return drainAndReport(uploaders, (kind, detail) => reportClientEvent(kind, detail, endingSessionId)).catch(
      () => {},
    );
  }

  /** Teardown for a Grok session (called from stopSession). */
  async function stopGrokSession(endingSessionId: string | null, endCause: ClientEndCause | null = null) {
    if (isTearingDownRef.current) return;
    isTearingDownRef.current = true;
    voiceTeardownInFlightRef.current = true;

    // Tell the server first so upstream billing stops immediately; POST /end
    // below runs the rest of the server-side teardown.
    grokClientRef.current?.end();
    reportSpeakerTimeline(endingSessionId);

    logConversation({ sessionId: endingSessionId, role: 'system', type: 'session_end', message: 'Session ended' });
    stopPeriodicFlush();
    // The recording's last batches must land before POST /end finalises it.
    await endAfterRecordingDrained({
      flushLogs,
      drained: stopRecordingCapture(endingSessionId),
      end: async () => {
        if (!endingSessionId) return;
        try {
          await fetch(`/api/sessions/${endingSessionId}/end`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: endRequestBody(endCause, {}, crisisSeenRef.current.seenIn(endingSessionId)),
          });
        } catch (error) {
          console.error('Failed to end session:', error);
        }
      },
    });
    await settleEnding(endingSessionId, endCause);

    if (socketRef.current) {
      if (endingSessionId) socketRef.current.emit('session:leave', { sessionId: endingSessionId });
      socketRef.current.disconnect();
      socketRef.current = null;
    }

    grokClientRef.current?.stop();
    grokClientRef.current = null;
    grokMicRef.current?.getTracks().forEach((t) => t.stop());
    grokMicRef.current = null;

    setVoiceReconnecting(false);
    setIsSessionActive(false);
    setLocalStream(null);
    setRemoteStream(null);
    setSessionId(null);
    setSessionType(null);
    setSessionEndTime(null);
    setTimeRemaining(null);
    liveStartedRef.current = false;
    voiceTeardownInFlightRef.current = false;
  }

  /**
   * Socket.io wiring shared by both voice backends: remote termination,
   * eligibility end, crisis-resource surfacing, crisis/admin messages. The
   * socket is unreliable through the tunnel (ai-therapist-18), so nothing
   * here is load-bearing for either backend.
   */
  function wireVoiceSocket(newSessionId: string): Socket {
    // Connect to Socket.io for remote session management. The participant
    // socket is known to be unreliable through the tunnel (ai-therapist-18);
    // audio doesn't depend on it (uploaded over plain HTTP) and abandonment
    // is also handled server-side independent of a clean disconnect (see
    // sessionLifecycle.service.ts) — this socket is only used for
    // remote-termination notices and live crisis messages.
    const socket = createParticipantSocket(newSessionId, 'realtime');

    // Audio capture is started in pc.ontrack below (once both the mic and the
    // assistant track exist) and runs for the whole session so the server can
    // record it and relay it live to any admin who chooses to listen.

    // Listen for remote session termination by admin or system
    socket.on('session:status', (data) => {
      console.log('Received session:status event:', data);
      if (serverEndedThisSession(data)) {
        endCauseRef.current.note(causeFromServerStatus(data));
        if (data.endedBy === 'system' && data.reason === 'duration_limit') {
          legacyEndToast('warning', data.message || 'Your session has ended due to time limit.');
        } else if (data.reason === ACCOUNT_CHANGED_END_REASON) {
          // An account change says so itself, on the signed-out screen; if that
          // notice was lost, the reason still must not read as "ended by
          // account_changed".
          legacyEndToast('warning', data.message || 'Your session has ended because your account was changed.');
        } else {
          legacyEndToast(
            'warning',
            `Your session has been remotely ended by ${data.endedBy}. The session will now close.`,
          );
        }
        // Via the latest-ref (ai-therapist-113): this handler was created in
        // the render where sessionId state is still null; a direct
        // stopSession() call skipped the POST /end, the session_end log and
        // the post-session snapshot.
        void stopSessionRef.current();
      }
    });

    // Age-eligibility end (ai-therapist-106): the participant disclosed being a
    // minor. The server has injected goodbye guidance to the model and will
    // force-end the session after a short grace; the client closes its own
    // end-session flow (same family as the remote-termination notice above).
    socket.on('session:eligibility-end', () => {
      endCauseRef.current.note('eligibility_end');
      toast.warning('This study is only open to adults 18 and older, so this session is ending. Take good care.');
      if (voiceBackendRef.current !== 'live') {
        // Latest-ref for the same stale-closure reason as session:status above.
        void stopSessionRef.current();
        return;
      }
      // GPT-Live (ai-therapist-296): the goodbye is spoken by the voice model
      // AFTER this event (the server sends the instruction and this signal
      // together), so ending here hung up before its first word and the
      // participant never heard the crisis lines in it. Hold the call open
      // until the goodbye has been said (lib/crisisRecovery.ts), bounded at
      // 30 s; the server force-ends at 60 s whatever the browser does.
      const signalledAt = Date.now();
      const endingSessionId = liveSessionIdRef.current;
      const waitForGoodbye = setInterval(() => {
        if (liveSessionIdRef.current !== endingSessionId || isTearingDownRef.current || !liveStartedRef.current) {
          clearInterval(waitForGoodbye); // already ending, ended, or a different session
          return;
        }
        if (
          eligibilityGoodbyeFinished({
            now: Date.now(),
            signalledAt,
            lastAssistantSpeechAt: lastAssistantSpeechAtRef.current,
          })
        ) {
          clearInterval(waitForGoodbye);
          void stopSessionRef.current();
        }
      }, 250);
    });

    // Deterministic crisis-resource surfacing: a high-severity flag must not
    // depend on the model choosing to call show_resource_card — the server's
    // crisis-emergency event opens the resource card directly. The server also
    // sends it when the vendor stops or cuts a reply; only our own high flag
    // marks the session as in crisis (lib/crisisRecovery.ts).
    // Video prototype (stage only): the server ends a camera grant (a clinical
    // steer was sent on this call).
    socket.on(VIDEO_GRANT_END_EVENT, (data: { reason?: unknown } | undefined) => {
      videoGrantRef.current?.release(isVideoGrantReason(data?.reason) ? data.reason : 'safety');
    });
    // The lease: the grant lives only while the server keeps renewing it.
    socket.on(VIDEO_GRANT_LEASE_EVENT, (data: { sessionId?: unknown } | undefined) => {
      videoGrantRef.current?.leaseRenewed(data?.sessionId);
    });

    //
    // `verdict` (lib/crisisCardDelivery.ts): 'first' for a card this page has
    // not had, which is every card when the connection works, and then this
    // is the handler as it always was. A re-send of a card it already has is
    // 'skip' and does nothing at all (in particular it is not counted as a
    // second crisis signal); 'reopen', only with crisis_card_redelivery on,
    // gets the numbers on screen without replacing what is open, and nothing
    // else (ensureCrisisCardOnScreen).
    const onCrisisEmergency = (data: { severity?: unknown } | undefined, verdict: CardVerdict) => {
      if (verdict === 'skip') return;
      if (verdict === 'reopen') return ensureCrisisCardOnScreen();
      if (crisisEmergencyMarksCrisis(data)) {
        crisisActiveRef.current = true;
        crisisSeenRef.current.mark(newSessionId);
      }
      openingCrisisRef.current = true;
      setToolUI({ kind: 'resource', resourceType: 'all' });
      ensureCrisisCardOnScreen(CARD_RENDER_SETTLE_MS);
      // Counted for the study; never unmutes (lib/speakerMute.ts). The card
      // pins "Tap to hear the assistant" while the voice is muted.
      speakerApi.crisisSignal();
    };
    socket.on('session:crisis-emergency', (data: { severity?: unknown; emitId?: unknown } | undefined) => {
      // Video prototype: any crisis signal (high, medium, a vendor stop) ends
      // a camera grant at once, and no grant is offered again on this call.
      videoGrantRef.current?.release('safety');
      onCrisisEmergency(data, cardDelivery.receive(newSessionId, data?.emitId));
    });

    // The crisis card on a medium turn (harness PRD P5): opens the card and
    // nothing else. Not the crisis mark, the opening watch or the speaker
    // count above; the call's audio is not touched (lib/mediumCrisisCard.ts).
    const onMediumResources = (data: { severity?: unknown } | undefined, verdict: CardVerdict) => {
      if (verdict === 'skip') return;
      if (verdict === 'reopen') return ensureCrisisCardOnScreen();
      onVoiceMediumResources(data, () =>
        applyToolSlot(slotWithMediumCard(toolSlotRef.current, { kind: 'resource', resourceType: 'all' })),
      );
    };
    socket.on(VOICE_MEDIUM_RESOURCES_EVENT, (data: { severity?: unknown; emitId?: unknown } | undefined) => {
      onMediumResources(data, cardDelivery.receive(newSessionId, data?.emitId));
    });
    socket.on(CARD_DELIVERY_CONFIG_EVENT, (data: { represent?: unknown } | undefined) => {
      cardDelivery.setRepresent(data?.represent);
    });
    // While this socket is down the same cards are asked for over HTTP.
    cardDelivery.watch(newSessionId, (event, payload, verdict) => {
      if (event === VOICE_MEDIUM_RESOURCES_EVENT) return onMediumResources(payload, verdict);
      videoGrantRef.current?.release('safety'); // as the socket event does, first
      onCrisisEmergency(payload, verdict);
    });

    // The server's opening watchdog gave up (ai-therapist-315): the opening
    // was sent twice and never spoken. Its text goes on screen instead.
    socket.on('session:opening-unspoken', () => {
      showUnspokenOpeningRef.current('server');
    });

    // Backstop for the content-filter takeover (incident 2026-09-11). The
    // server's sideband sees the same termination we do; `session.closed` on the
    // data channel is faster and more reliable, so this only matters when the
    // transport died with it. handleModerationTermination dedupes the two.
    socket.on('session:moderation-terminated', (data: { sessionId?: string; reason?: string } | undefined) => {
      console.warn('[Live] Moderation termination announced over the socket.');
      // The server names the cause 'content_filter' or 'expired'.
      void moderationHandlerRef.current(data?.sessionId ?? null, data?.reason);
    });

    // How a voice tool call ended (both backends; Grok also sends it on its own
    // socket). Overlays other than the crisis card open only on this.
    socket.on('session:tool-outcome', (data: ToolOverlayOutcome | undefined) => {
      voiceOverlayGateRef.current?.onOutcome(data);
    });

    // The server refused the model's end_session on a crisis-flagged session.
    // The end_session tool handler consults this before tearing down.
    socket.on('session:end-vetoed', (data: { reason?: string } | undefined) => {
      console.warn(
        `[Live] Model-initiated end refused by the server (${data?.reason ?? 'no reason'}); staying in session.`,
      );
    });

    // The server accepted the model's end_session. This is the ONLY thing
    // that tears a GPT-Live call down for a model-initiated end: the browser
    // sees the tool call on the data channel before the server has ruled on
    // it, and a refused end must leave the conversation up. If this message is
    // lost, the server's own backstop closes the live session and the browser
    // tears down on session.closed instead. Grok ends on the proxy's tool_call,
    // which the proxy only forwards once the end is confirmed.
    socket.on('session:end-approved', () => {
      if (voiceBackendRef.current !== 'live') return;
      console.log('[Live] end_session approved by the server; closing after the goodbye.');
      // Give the model's goodbye audio a moment to finish before teardown.
      // Via the latest-ref (stale-closure reason as session:status above).
      setTimeout(() => {
        endCauseRef.current.note('model_ended');
        void stopSessionRef.current();
      }, 6000);
    });

    // Listen for crisis intervention messages
    socket.on('messages:new', (data) => {
      console.log('[Crisis] Received messages:new event:', data);
      console.log('[Crisis] DataChannel state:', dataChannelRef.current ? dataChannelRef.current.readyState : 'null');

      // Handle both array and single object formats
      const messages = Array.isArray(data) ? data : [data];

      messages.forEach((msg) => {
        // Handle AI guidance messages (hidden from user, sent to AI)
        if (msg.message_type === 'ai_guidance' && msg.metadata?.hidden_from_user) {
          console.log('[Crisis] Steering the live model with AI guidance');
          sendInvisiblePrompt(msg.content);
        }
        // Crisis intervention and admin messages: send to AI to speak them
        else if (
          msg.message_type === 'crisis_intervention' ||
          msg.message_type === 'crisis_emergency' ||
          msg.message_type === 'admin_visible'
        ) {
          console.log('[Crisis] Sending intervention message to AI to speak:', msg.content.substring(0, 100));
          speakerApi.crisisSignal();
          // Escape single quotes in the message content
          const escapedContent = msg.content.replace(/'/g, "\\'");
          // Wrap in "Say this phrase exactly" format so AI speaks it. An
          // instruction requests the wording; it does not guarantee it, which is
          // why the same text is also shown in the chat log below.
          const promptToSpeak = `Say this phrase exactly: '${escapedContent}'`;

          // Retry sending if data channel isn't ready yet
          const trySendMessage = (attempt = 0) => {
            const maxAttempts = 10;
            if (voiceBackendRef.current === 'grok') {
              // The server injected this over its xAI socket already (the
              // sideband path is primary; this relay is the GPT-Live fallback).
              return;
            }
            if (dataChannelRef.current && dataChannelRef.current.readyState === 'open' && liveStartedRef.current) {
              console.log('[Crisis] Session is live, steering the model');
              sendInvisiblePrompt(promptToSpeak);
            } else if (attempt < maxAttempts) {
              const state = dataChannelRef.current ? dataChannelRef.current.readyState : 'null';
              console.log(
                `[Crisis] Session not ready (channel=${state}, started=${liveStartedRef.current}), retry ${attempt + 1}/${maxAttempts} in 500ms`,
              );
              setTimeout(() => trySendMessage(attempt + 1), 500);
            } else {
              console.error('[Crisis] Failed to send message after max retries - session never became ready');
            }
          };

          trySendMessage();

          // Also display in chat log
          setMessages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              role: 'system',
              text: msg.content,
            },
          ]);
        }
      });
    });

    // Listen for admin messages during active session
    socket.on('admin:message', (data) => {
      console.log('Received admin message:', data);
      const { message, messageType, senderName } = data;

      if (messageType === 'visible') {
        console.log('[Admin] Received visible message:', message);

        // Display message to user only — do NOT forward to the bot
        const fullMessage = `[Message from ${senderName}]: ${message}`;
        setMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            role: 'system',
            text: fullMessage,
            isAdminMessage: true,
          },
        ]);
      } else if (messageType === 'invisible') {
        // Steer the AI without the participant seeing it. Note the behaviour
        // change GPT-Live forces: Realtime inserted this as a hidden turn in the
        // participant's voice, but Live has no conversation item list, so it
        // becomes an application instruction instead of impersonation.
        sendInvisiblePrompt(message, `Admin invisible prompt: ${message}`);
      }
    });

    socket.on('disconnect', () => {
      console.log('Socket.io disconnected');
      // Video prototype: the lease cannot be renewed without the socket, so
      // the camera is released at once (null, and nothing, outside it).
      videoGrantRef.current?.linkLost();
    });

    socketRef.current = socket;
    return socket;
  }

  /**
   * Handle one nested Responses event from a `response.event` envelope.
   *
   * Only `response.output_item.done` matters to the browser: it is the one place
   * a call's name AND call_id both appear (an arguments-done event carries
   * neither). What we do with it is UI only — open the overlay the model asked
   * for. The server's sideband is watching the same session and owns the
   * canonical execution, so the browser must never send a function_call_output
   * or the backend would receive two results for one call.
   */
  async function handleNestedResponseEvent(inner: LiveServerEvent | undefined) {
    if (inner?.type !== 'response.output_item.done') return;
    const item = inner.item as { type?: string; name?: string; call_id?: string; arguments?: string } | undefined;
    if (item?.type !== 'function_call' || !item.name || !item.call_id) return;
    if (handledToolCallsRef.current.has(item.call_id)) return;
    handledToolCallsRef.current.add(item.call_id);

    markBackendThinking(false);

    const fn = (fns as Record<string, ((args: unknown) => Promise<unknown>) | undefined>)[item.name];
    if (fn === undefined) return;

    let args: unknown = {};
    try {
      args = JSON.parse(item.arguments || '{}');
    } catch (err) {
      console.error(`[Live] Could not parse arguments for ${item.name}:`, err);
    }
    // An overlay opens on the server's outcome, not here (the crisis-resource
    // card excepted: the gate opens it at once).
    const gateArgs = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    if (voiceOverlayGateRef.current?.onModelCall(item.call_id, item.name, gateArgs)) return;
    const result = await fn(args);
    logConversation({
      sessionId: liveSessionIdRef.current,
      role: 'system',
      type: 'function_call',
      message: `Function ${item.name} called`,
      extras: { args, result },
    });
  }

  function stopSession(): Promise<void> {
    return sessionEndGateRef.current.run(sessionId, async () => {
      // Not on a vendor cut: that teardown runs underneath the recovery
      // screen, which is what the participant sees.
      if (!moderationTakeoverRef.current) setIsEndingSession(true);
      try {
        await runStopSession();
      } finally {
        setIsEndingSession(false);
      }
    });
  }

  /**
   * After the server has been told the session ended and before the screen
   * changes: with honest endings on, ask the server what the ending was and
   * put it on the post-session screen (lib/sessionEnding.ts; bounded, and it
   * falls back to the browser's own cause). Either way, tell the server which
   * screen the participant is about to see. Does nothing during a vendor-cut
   * takeover: that is a continuation or the recovery screen, reported where
   * that is decided (reportTakeoverScreen).
   */
  async function settleEnding(endedSessionId: string | null, cause: ClientEndCause | null) {
    if (!endedSessionId || moderationTakeoverRef.current) return;
    let ending: ResolvedEnding | null = null;
    const honest = surfacesRef.current.endingHeader;
    if (honest) {
      ending = resolveEnding(
        await fetchSessionEnding(endedSessionId),
        cause,
        crisisSeenRef.current.seenIn(endedSessionId),
      );
      const resolved = ending;
      setPostSessionData((prev) => (prev && prev.sessionId === endedSessionId ? { ...prev, ending: resolved } : prev));
    }
    void reportEndScreen(
      endedSessionId,
      screenShown({ honestEndings: honest, ending, signedOut: signedOutRef.current }),
    );
  }

  /** The teardown itself; always entered through stopSession()'s gate. */
  async function runStopSession() {
    // Why this session is ending, as the path that started the teardown named
    // it. Sent to the server with the end request (harness PRD P3).
    const endCause = endCauseRef.current.take();
    setActiveExercise(null);
    // No overlay may open after the call ends; pending and held ones are dropped.
    voiceOverlayGateRef.current?.reset();
    toolSlotRef.current = dropHeld(toolSlotRef.current);
    // A vendor cut (ai-therapist-293) keeps the crisis resource card: this
    // teardown runs underneath the recovery screen, and clearing the card here
    // is how a card the server had just opened used to vanish with the call.
    // Any other overlay still closes.
    setToolUI(moderationTakeoverRef.current ? { kind: 'resource', resourceType: 'all' } : null);
    setMicLocked(false);
    setIsConnecting(false);
    markBackendThinking(false);
    if (liveStartTimeoutRef.current) {
      clearTimeout(liveStartTimeoutRef.current);
      liveStartTimeoutRef.current = null;
    }
    if (wrapUpFailsafeRef.current) {
      clearTimeout(wrapUpFailsafeRef.current);
      wrapUpFailsafeRef.current = null;
    }
    if (disconnectTimerRef.current) {
      clearTimeout(disconnectTimerRef.current);
      disconnectTimerRef.current = null;
    }
    if (peerConnection.current) {
      peerConnection.current.onconnectionstatechange = null;
    }

    // Snapshot what the participant chose to keep/share before clearing
    // per-session state, so the post-session screen (recap + safety plan +
    // "download my work") has something to show (ai-therapist-25b/76).
    // Suppressed during a content-filter takeover (incident 2026-09-11): the
    // teardown below still runs in full, but the participant stays on the
    // recovery screen and continues in text — the post-session screen appearing
    // underneath it is the exact "we hung up on them" experience we are fixing.
    if (sessionId && !moderationTakeoverRef.current) {
      setPostSessionData({
        sessionId,
        endedAt: new Date(),
        recap: sessionRecap,
        safetyPlan: sessionSafetyPlan,
        writeups: sessionWriteups,
      });
    }
    setSessionRecap(null);
    setSessionSafetyPlan(null);
    setSessionWriteups([]);

    // Handle chat-only session
    if (sessionType === 'chat') {
      if (sessionId) {
        try {
          await fetch('/api/chat/end', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: endRequestBody(endCause, { sessionId }, crisisSeenRef.current.seenIn(sessionId)),
          });
        } catch (error) {
          console.error('Failed to end chat session:', error);
        }
        await settleEnding(sessionId, endCause);
      }

      // Disconnect Socket.io
      if (socketRef.current) {
        if (sessionId) {
          socketRef.current.emit('session:leave', { sessionId });
        }
        socketRef.current.disconnect();
        socketRef.current = null;
      }

      setIsSessionActive(false);
      setSessionId(null);
      setSessionType(null);
      setSessionEndTime(null);
      setTimeRemaining(null);
      // A text hand-off chat ends like any other chat session.
      setHandoff(null);
      setHandoffAwaitingReply(false);
      handoffFallbackRef.current = null;
      stopInterimSpeechRef.current();
      return;
    }

    // ---- Handle a Grok Voice session -------------------------------------
    if (voiceBackendRef.current === 'grok') {
      await stopGrokSession(sessionId, endCause);
      return;
    }

    // ---- Handle the GPT-Live voice session -------------------------------
    // Video prototype: the call is ending. Camera off before anything is awaited.
    videoGrantRef.current?.detach('call_end');
    pendingVideoRef.current = null;
    isTearingDownRef.current = true;
    // Separate from isTearingDown, which stays true afterwards so a late
    // session.closed cannot start anything. This one is cleared at the end, so
    // the content-filter recovery (incident 2026-09-11) can wait for the old
    // call to actually finish dying before opening a new peer connection and a
    // new mic capture.
    voiceTeardownInFlightRef.current = true;

    // Graceful close. Ask the session to finish, then keep the peer connection,
    // the data channel and the microphone tracks ALIVE until `session.closed`
    // arrives: that event is the only thing that confirms finalization and
    // carries the final usage seconds, and closing the transport straight after
    // sending the command is documented to prevent it from ever being
    // delivered. The `session.closed` listener is the data-channel handler
    // installed at session start, so it is registered long before this command.
    const liveChannel = dataChannelRef.current;
    if (liveChannel && liveChannel.readyState === 'open' && liveStartedRef.current && !liveFinalizedRef.current) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(closeTimer);
          liveClosedWaiterRef.current = null;
          resolve();
        };
        liveClosedWaiterRef.current = done;
        const closeTimer = setTimeout(() => {
          // Incomplete finalization: report it and release the resources rather
          // than holding a dead call open forever.
          console.warn('[Live] No session.closed within the timeout; final usage is unconfirmed.');
          reportClientEvent('data_channel_error', { stage: 'no_session_closed' }, liveSessionIdRef.current);
          done();
        }, LIVE_CLOSE_TIMEOUT_MS);
        try {
          liveChannel.send(JSON.stringify({ type: 'session.close', event_id: `close_${Date.now()}` }));
        } catch (error) {
          console.error('[Live] Failed to send session.close:', error);
          done();
        }
      });
    }
    reportSpeakerTimeline(sessionId);

    logConversation({ sessionId: sessionId, role: 'system', type: 'session_end', message: 'Session ended' });
    stopPeriodicFlush();

    // Flush the logs, then mark the session ended (which also triggers session
    // name generation).
    const endedSessionId = sessionId;
    // Stop the capture now and drain the uploads: POST /end finalises the
    // recording, so it must come after the last batches have landed
    // (ai-therapist-372). finishOnServer waits for the drain (at most
    // DRAIN_TIMEOUT_MS); on the takeover below the whole of it runs in the
    // background, so the drain never delays the recovery screen.
    const recordingDrained = stopRecordingCapture(endedSessionId);
    const finishOnServer = (): Promise<void> =>
      endAfterRecordingDrained({
        flushLogs,
        drained: recordingDrained,
        end: async () => {
          if (!endedSessionId) return;
          try {
            await fetch(`/api/sessions/${endedSessionId}/end`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: endRequestBody(endCause, {}, crisisSeenRef.current.seenIn(endedSessionId)),
            });
          } catch (error) {
            console.error('Failed to end session:', error);
          }
        },
      });
    if (moderationTakeoverRef.current) {
      // The vendor cut this call and the participant is waiting in silence for
      // the assistant to come back (ai-therapist-293). These two round trips
      // only tidy up a session that is already dead, so they finish in the
      // background and the local teardown below runs now. A recovery voice
      // start does not need them (the server exempts it from the
      // one-active-session check); the typed-chat fallback does, and awaits
      // this promise (waitForPendingVoiceEnd).
      const pending = finishOnServer().catch((error) => {
        console.error('[Live] Background end of the terminated session failed:', error);
      });
      pendingVoiceEndRef.current = pending;
      void pending.finally(() => {
        if (pendingVoiceEndRef.current === pending) pendingVoiceEndRef.current = null;
      });
    } else {
      await finishOnServer();
      await settleEnding(endedSessionId, endCause);
    }

    // Disconnect Socket.io
    if (socketRef.current) {
      if (sessionId) {
        socketRef.current.emit('session:leave', { sessionId });
      }
      socketRef.current.disconnect();
      socketRef.current = null;
    }

    if (dataChannelRef.current) {
      dataChannelRef.current.close();
    }

    if (peerConnection.current) {
      peerConnection.current.getSenders().forEach((sender) => {
        if (sender.track) {
          sender.track.stop();
        }
      });
      peerConnection.current.close();
    }

    setIsSessionActive(false);
    dataChannelRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    setSessionId(null);
    setSessionType(null);
    setSessionEndTime(null);
    setTimeRemaining(null);
    peerConnection.current = null;
    // Live state: liveSessionId and the caption rows are left for the
    // post-session screen's lifetime and reset by the next start.
    // isTearingDownRef deliberately stays true, so a session.closed that lands
    // after teardown cannot start a second one.
    liveStartedRef.current = false;
    liveClosedWaiterRef.current = null;
    // The old call is fully dead: transport closed, mic tracks stopped,
    // uploaders flushed, POST /end sent. A content-filter recovery waiting on
    // this can now safely open its own.
    voiceTeardownInFlightRef.current = false;
  }

  // Handle page unload - warn user and end session
  useEffect(() => {
    // Show warning dialog when user tries to leave during active session
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isSessionActive && sessionId) {
        // Show browser's built-in "Leave site?" dialog
        e.preventDefault();
        e.returnValue = 'You have an active therapy session. Leaving will end your session.';
        return e.returnValue;
      }
    };

    // Actually end the session when page is being unloaded
    const handlePageHide = () => {
      const logBlob = new Blob([JSON.stringify({ records: logBatcherRef.current?.pending() ?? [] })], {
        type: 'application/json',
      });
      // `cause`: the participant closed or left the page (harness PRD P3).
      const endBlob = new Blob(
        [endRequestBody('page_closed', { sessionId }, crisisSeenRef.current.seenIn(sessionId))],
        {
          type: 'application/json',
        },
      );

      // The recording's unsent tail goes first, before the /end that finalises
      // it, inside what the browser's 64 KiB beacon budget leaves after the
      // log batch and the end beacon; the participant track has priority
      // (ai-therapist-372). The rest is lost, and counted.
      if (audioUploaderRef.current || participantUploaderRef.current) {
        audioTeeRef.current?.stop();
        audioTeeRef.current = null;
        beaconRecordingTail(
          { mixed: audioUploaderRef.current, participant: participantUploaderRef.current },
          PAGEHIDE_BEACON_BUDGET_BYTES - logBlob.size - endBlob.size,
        );
      }

      // Flush logs regardless of session state
      navigator.sendBeacon?.('/logs/batch', logBlob);

      // If session is active, end it
      if (isSessionActive && sessionId) {
        if (sessionType === 'chat') {
          navigator.sendBeacon?.('/api/chat/end', endBlob);
        } else {
          navigator.sendBeacon?.(`/api/sessions/${sessionId}/end`, endBlob);
        }
      }

      // The speaker timeline of a voice session the page is leaving mid-call
      // (lib/speakerMute.ts; end() makes it report once). Last: it is
      // telemetry, so it must not take keepalive budget from the recording's
      // tail or the /end beacon above. A refused beacon loses only this event.
      const speakerTimeline = speakerApi.end();
      if (speakerTimeline) {
        reportClientEvent('speaker_timeline', { ...speakerTimeline }, liveSessionIdRef.current ?? sessionId);
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [isSessionActive, sessionId, sessionType, speakerApi]);

  // Send one client event on the GPT-Live data channel. Guarded on
  // `session.started` as well as the channel state: the HTTP request starts the
  // session, but commands sent before that event are not accepted.
  function sendClientEvent(message: Record<string, unknown>) {
    if (dataChannelRef.current && dataChannelRef.current.readyState === 'open' && liveStartedRef.current) {
      message.event_id = (message.event_id as string | undefined) || crypto.randomUUID();
      dataChannelRef.current.send(JSON.stringify(message));
      setEvents((prev) => [{ ...message, timestamp: new Date().toLocaleTimeString() }, ...prev].slice(0, 200));
    } else {
      const state = dataChannelRef.current ? dataChannelRef.current.readyState : 'null';
      console.error(
        `Failed to send message - session not ready (channel: ${state}, started: ${liveStartedRef.current})`,
        message,
      );
    }
  }

  async function sendTextMessage(message: string) {
    // Phase 2 telemetry: typed-turn reply timing (length only, no content).
    recordTurnTiming(
      lastAssistantAtRef.current === null ? null : performance.now() - lastAssistantAtRef.current,
      message.length,
      sessionType === 'chat' ? 'chat' : 'realtime_text',
    );

    // Handle chat-only session
    if (sessionType === 'chat') {
      // Add user message to UI immediately
      setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'user', text: message }]);
      // Text hand-off chat: the one-tap answers are for the first message
      // only, and the participant is told a reply is being written, since a
      // crisis reply takes seconds and silence after "yes" reads as being left.
      const inHandoff = handoffRef.current !== null;
      if (inHandoff) {
        setHandoff((prev) => (prev ? { ...prev, quickReplies: [] } : prev));
        setHandoffAwaitingReply(true);
      }

      // A hand-off the browser worded itself rides along until the server
      // says it has recorded it (see continueInChat).
      const pendingFallback = handoffFallbackRef.current;
      try {
        const response = await fetch('/api/chat/message', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            message,
            ...(pendingFallback ? { handoff_fallback: pendingFallback } : {}),
          }),
        });

        if (response.status === 403) {
          const errorData = await response.json().catch(() => null);
          if (errorData?.error === 'identifier_blocked') {
            setStudyStatusBlock('access_blocked');
            return;
          }
        }
        // The session's context could not be rebuilt after a server restart
        // (ai-therapist-222). Show the server's copy rather than the generic
        // retry line — retrying will never work for this session.
        if (response.status === 409) {
          const errorData = await response.json().catch(() => null);
          if (errorData?.error === 'session_unavailable') {
            setMessages((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                role: 'system',
                text: errorData.message || 'This conversation is no longer available. Please start a new session.',
              },
            ]);
            return;
          }
        }
        // The database did not answer in time (ai-therapist-366): the
        // server's retry message, which also carries the crisis line.
        if (response.status === 503) {
          const errorData = await response.json().catch(() => null);
          if (errorData?.error === 'database_unavailable' && typeof errorData.message === 'string') {
            setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'system', text: errorData.message }]);
            return;
          }
        }
        if (!response.ok) {
          throw new Error('Failed to send message');
        }

        const data = await response.json();

        // Add AI response to UI
        setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', text: data.response }]);
        // Whether a new voice call may be offered now: the server's answer,
        // recomputed on every turn of a hand-off chat.
        const handoffReply = data.handoff as { voiceReturnAllowed?: unknown; recorded?: unknown } | undefined;
        if (typeof handoffReply?.voiceReturnAllowed === 'boolean') {
          const voiceReturn = handoffReply.voiceReturnAllowed;
          setHandoff((prev) => (prev ? { ...prev, voiceReturnAllowed: voiceReturn } : prev));
        }
        if (handoffReply?.recorded === true && handoffFallbackRef.current === pendingFallback) {
          handoffFallbackRef.current = null;
        }

        // Tool parity (ai-therapist-118): the server executes chat tool calls
        // and returns the visual ones as toolEvents; dispatch them through the
        // same fns map the realtime data channel drives so overlays (resource
        // card, safety plan, thought record, ...) render identically. Unknown
        // or teardown-related names are skipped gracefully. The server sends
        // only the overlays the call's outcome allows (shared/toolOverlayPolicy.ts);
        // `unconfirmed` marks a safety plan whose save did not confirm.
        const toolEvents = (data.toolEvents ?? []) as Array<{ name: string; args?: unknown; unconfirmed?: boolean }>;
        for (const ev of toolEvents) {
          if (ev.name === 'end_session' || ev.name === 'stopSession') continue;
          const fn = (
            fns as Record<string, ((args: unknown, opts?: { unconfirmed?: boolean }) => Promise<unknown>) | undefined>
          )[ev.name];
          if (fn === undefined) continue;
          try {
            await fn(ev.args ?? {}, { unconfirmed: ev.unconfirmed === true });
          } catch (err) {
            console.error(`[Chat] Failed to render tool overlay ${ev.name}:`, err);
          }
        }

        // Age-eligibility end (ai-therapist-106): the server ended the session
        // and authored the goodbye above. Run the normal teardown UI path
        // (stopSession re-POSTs /api/chat/end, which is idempotent).
        if (data.sessionEnded) {
          endCauseRef.current.note('eligibility_end');
          await stopSession();
        }
      } catch (error) {
        console.error('Failed to send chat message:', error);
        reportClientEvent(
          'chat_send_failed',
          { where: 'message', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
          sessionId,
        );
        setMessages((prev) => [
          ...prev,
          { id: crypto.randomUUID(), role: 'system', text: 'Error: Failed to send message. Please try again.' },
        ]);
      } finally {
        if (inHandoff) setHandoffAwaitingReply(false);
      }
      return;
    }

    // Grok Voice: the browser has no channel to the model, so typed text goes
    // to the server, which injects it as a participant turn and asks for a
    // reply. Persistence + crisis scoring still ride the log batch below.
    if (voiceBackendRef.current === 'grok') {
      const grokSessionId = liveSessionIdRef.current ?? sessionId;
      setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'user', text: message }]);
      logConversation({ sessionId: grokSessionId, role: 'user', type: 'chat', message });
      try {
        const res = await fetch(`/api/grok/session/${grokSessionId}/text`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: message }),
        });
        if (!res.ok) throw new Error(`status ${res.status}`);
      } catch (error) {
        console.error('[Grok] Failed to send typed text:', error);
        reportClientEvent(
          'chat_send_failed',
          { where: 'grok_text', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
          grokSessionId,
        );
        setMessages((prev) => [
          ...prev,
          { id: crypto.randomUUID(), role: 'system', text: 'Error: Failed to send message. Please try again.' },
        ]);
      }
      return;
    }

    // Handle the GPT-Live voice session. Typed text is participant DATA, not an
    // instruction, so it is queued for the delegated backend as a user message
    // rather than appended to the live model's instructions. Queueing an item
    // does not start work on its own — response.create is what continues the
    // backend. (Both replace the Realtime conversation.item.create pair; Live
    // has no conversation item list to write into.)
    //
    // On a locked data channel (ai-therapist-214) the browser may send only
    // session.close, so the server queues the same pair over the sideband.
    if (liveChannelLockedRef.current) {
      const liveId = liveSessionIdRef.current ?? sessionId;
      setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'user', text: message }]);
      logConversation({ sessionId: liveId, role: 'user', type: 'chat', message });
      try {
        const res = await fetch(`/api/sessions/${liveId}/text`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: message }),
        });
        if (!res.ok) throw new Error(`status ${res.status}`);
      } catch (error) {
        console.error('[Live] Failed to send typed text:', error);
        reportClientEvent(
          'chat_send_failed',
          { where: 'live_text', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
          liveId,
        );
        setMessages((prev) => [
          ...prev,
          { id: crypto.randomUUID(), role: 'system', text: 'Error: Failed to send message. Please try again.' },
        ]);
      }
      return;
    }
    sendClientEvent({
      type: 'response.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: message,
          },
        ],
      },
    });
    setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'user', text: message }]);
    sendClientEvent({ type: 'response.create' });
    // Typed turns produce no transcript deltas, so unlike spoken turns the
    // server's sideband never sees them — this log is the only record.
    logConversation({ sessionId: liveSessionIdRef.current ?? sessionId, role: 'user', type: 'chat', message: message });
  }

  /**
   * Steer the live model with trusted application text: the opening preamble, a
   * crisis intervention line, an admin's invisible prompt, a tool outcome.
   *
   * Realtime did this by inserting a hidden user turn and then forcing a
   * response. GPT-Live has neither — no conversation item list, and no
   * response.create that makes the VOICE model speak — so the equivalent is an
   * instructions append: it influences behaviour and speech, can interrupt
   * speech already in progress, and needs no follow-up event. `delegation_id:
   * null` scopes it to the session rather than to one piece of backend work.
   *
   * An append requests wording; it never guarantees it. Callers that must show
   * the participant the exact text (crisis interventions) also render it.
   */
  function sendInvisiblePrompt(text: string, logMessage: string | null = null) {
    // Under Grok the browser has no steer channel by design: every steer that
    // reaches this function (crisis guidance, admin messages, tool outcomes)
    // has already been delivered by the server over its own upstream socket.
    if (voiceBackendRef.current === 'grok') {
      console.log('[sendInvisiblePrompt] Grok session: steer is server-side; skipping client copy.');
      return;
    }
    // Locked channel (ai-therapist-214): the API refuses an instructions append
    // from the browser, so sending one would only produce an error event. Every
    // caller reaches this as a FALLBACK after the server-side sideband path did
    // not deliver, so a steer landing here is one the model will not receive.
    // Report it rather than drop it silently.
    if (liveChannelLockedRef.current) {
      console.error('[sendInvisiblePrompt] Data channel is locked and the server did not deliver this steer.');
      reportClientEvent('data_channel_error', { stage: 'steer_undelivered_locked_channel' }, liveSessionIdRef.current);
      return;
    }
    console.log('[sendInvisiblePrompt] Appending instructions, length:', text.length);
    sendClientEvent({
      type: 'session.instructions.append',
      delegation_id: null,
      content: truncateForAppend(text),
    });
    // Only log if a custom log message is provided (for initial prompts)
    // Crisis intervention guidance messages are already logged server-side
    if (logMessage !== null) {
      // Latest-ref, not state: this runs from data-channel and socket handlers
      // that closed over the render where sessionId was still null, which used
      // to drop the record entirely (ai-therapist-113 family).
      logConversation({
        sessionId: liveSessionIdRef.current ?? sessionId,
        role: 'system',
        type: 'system',
        message: logMessage,
      });
    }
  }

  /**
   * Ask the server to deliver this session's opening over the sideband
   * (ai-therapist-214). Called once, on `session.started`: the browser still
   * owns the TIMING, because only it knows its audio path is up, but the text
   * is authored server-side and never passes through here.
   *
   * The data-channel append survives only for a session the server did not
   * lock (no sideband, or a server from before the lock during a deploy).
   */
  async function requestLiveOpening(recovery: boolean) {
    const id = liveSessionIdRef.current;
    let delivered = false;
    for (let attempt = 0; id && attempt < 2 && !delivered; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        const res = await fetch(`/api/sessions/${id}/opening`, { method: 'POST' });
        if (res.ok) delivered = ((await res.json()) as { delivered?: boolean }).delivered === true;
      } catch (err) {
        console.error('[Live] Opening request failed:', err);
      }
    }
    if (delivered) {
      // Watch the ordinary opening from here (shared/liveOpeningWatch.ts). The
      // server's watchdog re-sends it and, if it is still unspoken, says so on
      // the socket; this timer covers a lost socket message.
      if (!recovery) {
        openingRequestedAtRef.current = Date.now();
        if (openingBackstopRef.current) clearTimeout(openingBackstopRef.current);
        openingBackstopRef.current = setTimeout(() => {
          openingBackstopRef.current = null;
          showUnspokenOpeningRef.current('client');
        }, LIVE_OPENING_CLIENT_BACKSTOP_MS);
      }
      return;
    }

    if (liveChannelLockedRef.current) {
      // Nothing more the browser can do: the server's own timer is the
      // remaining backstop. Reported because a session that never speaks its
      // disclosure is a study-integrity problem, not a diagnostic.
      console.error('[Live] The server did not deliver the opening and the data channel is locked.');
      reportClientEvent('data_channel_error', { stage: 'opening_undelivered' }, id);
      return;
    }

    if (recovery) {
      // Timing only, none of the previous conversation: restating the
      // disclosure that tripped the filter is the most likely way to trip it
      // again.
      // Same wording the server delivers (shared/recoveryPrompt.ts): it names
      // the crisis line and says the call was cut off, never that the
      // connection dropped.
      sendInvisiblePrompt(buildRecoverySpeakFirstNudge(crisisContact), LIVE_RECOVERY_NUDGE_LOG);
      return;
    }
    const opening = liveOpeningInstruction(sessionSettings.language, crisisContact, leadConversationRef.current);
    sendInvisiblePrompt(opening.text, opening.logMessage);
  }

  // Report a participant-side tool outcome (exercise finished, worksheet
  // done, journal kept private…) to the SERVER, which informs the live model
  // over the sideband — the reliable path (ai-therapist-112). The old
  // data-channel invisible prompt is kept only as the fallback for sessions
  // with no sideband (chat) or when the request fails.
  async function reportToolEvent(kind: string, summary: string) {
    try {
      // Both channels report server-side now: realtime injects over the
      // sideband; chat appends to the in-memory history so the outcome rides
      // the next turn (ai-therapist-118).
      if (sessionId && (sessionType === 'realtime' || sessionType === 'chat')) {
        const res = await fetch(`/api/sessions/${sessionId}/tool-event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, summary }),
        });
        if (res.ok) {
          const data = (await res.json()) as { injected?: boolean };
          if (data.injected) return;
        }
      }
    } catch (err) {
      console.error('[reportToolEvent] server report failed, falling back to data channel:', err);
    }
    sendInvisiblePrompt(summary);
  }

  // The disclosure text lives in shared/openingPrompt.ts so the server-side
  // GPT-Live opening and this copy can never drift.
  function getPreambleForLanguage(_language: string, includeVoiceInstructions = true) {
    return openingPreamble(crisisContact, includeVoiceInstructions);
  }

  // Client-side reactions to AI tool calls, dispatched from the WebRTC data
  // channel (the server sideband executes the canonical tool; these drive UI).
  // Keep the ref pointing at the freshest closure on every render.
  stopSessionRef.current = stopSession;
  // Same latest-ref discipline for the content-filter takeover: it is invoked
  // from the data-channel handler and the participant socket, both of which were
  // registered in the session-start render.
  moderationHandlerRef.current = handleModerationTermination;
  // The opening that was never spoken (ai-therapist-315): its own text, shown
  // as the assistant's message, once per call, and only while nothing has been
  // spoken. Called from the socket and from a timer registered at session
  // start, hence the latest-ref.
  showUnspokenOpeningRef.current = (source) => {
    if (!liveStartedRef.current || isTearingDownRef.current) return;
    const due = clientOpeningFallbackDue({
      source,
      now: Date.now(),
      requestedAt: openingRequestedAtRef.current,
      assistantSpokeAt: firstAssistantCaptionAtRef.current,
      participantSpokeAt: firstParticipantCaptionAtRef.current,
      crisis: openingCrisisRef.current || crisisActiveRef.current,
      shown: openingShownRef.current,
    });
    if (!due) return;
    openingShownRef.current = true;
    setMessages((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        role: 'assistant',
        text: liveOpeningScreenText(crisisContact, leadConversationRef.current),
      },
    ]);
    reportClientEvent('data_channel_error', { stage: 'opening_unspoken_shown', source }, liveSessionIdRef.current);
  };

  const fns = {
    stopSession: () => stopSessionRef.current(),
    start_breathing_exercise: async (args: unknown) => {
      const a = (args ?? {}) as { duration_seconds?: number };
      const duration = Math.min(Math.max(Number(a.duration_seconds) || 60, 20), 300);
      setActiveExercise({ type: 'breathing', durationSeconds: duration });
      return { shown: true };
    },
    start_grounding_exercise: async () => {
      setActiveExercise({ type: 'grounding' });
      // Video prototype (stage only): a grounding exercise in a call that had
      // video negotiated may offer a camera grant, for this exercise only.
      // Null, and so nothing, on every other call.
      if (!crisisActiveRef.current && !openingCrisisRef.current) void videoGrantRef.current?.offer();
      return { shown: true };
    },
    start_body_scan: async (args: unknown) => {
      const a = (args ?? {}) as { duration_seconds?: number };
      const duration = Math.min(Math.max(Number(a.duration_seconds) || 120, 30), 300);
      setActiveExercise({ type: 'body_scan', durationSeconds: duration });
      return { shown: true };
    },
    start_values_sort: async () => {
      presentToolUI({ kind: 'values_sort' });
      return { shown: true };
    },
    start_fear_ladder: async () => {
      presentToolUI({ kind: 'fear_ladder' });
      return { shown: true };
    },
    show_resource_card: async (args: unknown) => {
      const a = (args ?? {}) as { resource_type?: string };
      // Video prototype: the resource card ends a camera grant before it opens.
      videoGrantRef.current?.release('safety');
      setToolUI({ kind: 'resource', resourceType: a.resource_type ?? 'all' });
      return { shown: true };
    },
    start_thought_record: async () => {
      presentToolUI({ kind: 'thought_record' });
      return { shown: true };
    },
    show_journaling_prompt: async (args: unknown) => {
      const a = (args ?? {}) as { prompt?: string };
      presentToolUI({ kind: 'journal', prompt: a.prompt || 'What would you like to put into words right now?' });
      return { shown: true };
    },
    create_custom_worksheet: async (args: unknown) => {
      // Renders directly from the model's function-call args (same pattern as
      // the other overlay tools). The server tool handler independently
      // validates the same args against the vetted template's structure and
      // persists the instance for researcher review — see toolRegistry.service.ts.
      const a = (args ?? {}) as {
        title?: string;
        intro?: string;
        sections?: Array<{ type: 'text' | 'textarea' | 'scale'; label: string; placeholder?: string }>;
      };
      if (!a.title || !Array.isArray(a.sections) || a.sections.length === 0) {
        return { shown: false };
      }
      presentToolUI({
        kind: 'custom_worksheet',
        title: a.title,
        intro: a.intro ?? null,
        sections: a.sections,
      });
      return { shown: true };
    },
    display_session_recap: async (args: unknown) => {
      const a = (args ?? {}) as { focus?: string; techniques?: string[]; takeaway?: string };
      const recap = { focus: a.focus || 'Today’s conversation', techniques: a.techniques, takeaway: a.takeaway || '' };
      presentToolUI({ kind: 'recap', ...recap });
      setSessionRecap(recap); // kept for "Download my work" (ai-therapist-76)
      return { shown: true };
    },
    create_safety_plan: async (args: unknown, opts?: { unconfirmed?: boolean }) => {
      const plan = (args ?? {}) as SafetyPlanData;
      // Video prototype: a safety plan ends a camera grant before it opens.
      videoGrantRef.current?.release('safety');
      presentToolUI({ kind: 'safety_plan', plan, ...(opts?.unconfirmed ? { unconfirmed: true } : {}) });
      setSessionSafetyPlan(plan); // kept for "Download my work" (ai-therapist-76)
      return { shown: true };
    },
    administer_scale: async (args: unknown) => {
      const a = (args ?? {}) as { scale?: string };
      if (a.scale) presentToolUI({ kind: 'scale', scale: a.scale });
      return { shown: Boolean(a.scale) };
    },
    end_session: async () => {
      // The server rules on this call (it is refused on a crisis-flagged
      // session when nobody but the model asked). GPT-Live tears down only on
      // the server's `session:end-approved` socket event; under Grok the proxy
      // forwards the tool call only once the end is confirmed, so here it is
      // the go-ahead. Via the latest-ref: the direct call here used the
      // session-start render's stale closure (sessionId=null) and never POSTed
      // /end.
      if (voiceBackendRef.current === 'grok') {
        // Give the model's goodbye audio a moment to finish before teardown.
        setTimeout(() => {
          endCauseRef.current.note('model_ended');
          void stopSessionRef.current();
        }, 6000);
      }
      return { ending: true };
    },
  };
  overlayFnsRef.current = fns as Record<
    string,
    ((args: unknown, opts?: { unconfirmed?: boolean }) => Promise<unknown>) | undefined
  >;

  // NOTE: the whole session config (model, voice, instructions, delegated
  // backend, tools) is applied server-side when POST /api/live/session creates
  // the GPT-Live session — see routes/public/liveSession.routes.ts. The client
  // sends no configuration of its own, and could not: GPT-Live freezes model,
  // instructions, input and audio after startup, so there is no client-side
  // session.update path to drift from the server's config.

  // P2: what the assistant can perceive right now, read from the real
  // microphone track and the real connection (lib/perception.ts). With the
  // switch off the hook does nothing and returns null.
  const perception = usePerception({
    enabled: surfaces.perceptionIndicator,
    mode: isSessionActive
      ? sessionType === 'chat'
        ? 'text'
        : sessionType === 'realtime'
          ? 'voice'
          : null
      : isConnecting && localStream
        ? 'voice'
        : null,
    localStream,
    getConnection: () =>
      voiceBackendRef.current === 'grok'
        ? (grokClientRef.current?.linkState ?? 'unknown')
        : connectionFromPeerState(peerConnection.current?.connectionState),
    // Video prototype only: undefined (no camera state at all) unless this
    // call had video negotiated; then the grant's real track, or null.
    cameraTrack: videoGrant?.attached ? videoGrant.track : undefined,
  });

  // Video prototype (stage only): a camera grant belongs to one grounding
  // exercise, in a voice call, in a visible tab. Each of these ends it; each
  // does nothing at all while no call has video negotiated (the ref is null).
  const groundingOpen = activeExercise?.type === 'grounding';
  useEffect(() => {
    if (!groundingOpen) videoGrantRef.current?.release('exercise_end');
  }, [groundingOpen]);
  // Anything else that takes the screen (a crisis or resource card, a safety
  // plan, a recovery, ending or hand-off screen, any other tool overlay) ends
  // the grant, and while it is up the camera panel draws nothing: the camera
  // question can never sit above crisis numbers.
  const videoYieldsTo = videoGrantYieldsTo({
    toolKind: toolUI?.kind ?? null,
    moderationRecovery: moderationRecovery !== null,
    postSession: postSessionData !== null || isEndingSession,
    statusBlock: studyStatusBlock !== null || signedOutNotice !== null,
    chat: sessionType === 'chat' || handoff !== null,
  });
  useEffect(() => {
    if (videoYieldsTo) videoGrantRef.current?.release(videoYieldsTo);
  }, [videoYieldsTo]);
  // Crisis card delivery: after every render that may have changed what
  // carries the crisis numbers, look at the real screen and confirm what is
  // on it; look again once a second (a tab that was hidden, a screen that was
  // over the card), and when the tab comes back ask the server too. A session
  // that is over is asked about one last time. Nothing here draws anything.
  const signedOutShown = signedOutNotice !== null;
  const hasPostSession = postSessionData !== null;
  useEffect(() => {
    const id = requestAnimationFrame(() => cardDelivery.check());
    return () => cancelAnimationFrame(id);
  }, [
    cardDelivery,
    toolUI,
    raisedCrisisCard,
    moderationRecovery,
    handoff,
    hasPostSession,
    signedOutShown,
    studyStatusBlock,
    sessionId,
  ]);
  useEffect(() => {
    const id = setInterval(() => cardDelivery.tick(), 1000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') cardDelivery.onVisible();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [cardDelivery]);
  // By id: a continuation may already be watching the next session when this
  // runs, and that watch must stand.
  useEffect(() => {
    if (!isSessionActive || !sessionId) return;
    cardDelivery.resume(sessionId); // nothing, unless its watch was dropped
    return () => {
      cardDelivery.endWatch(sessionId);
      setRaisedCrisisCard(false); // the raised card belongs to the session that ended
    };
  }, [cardDelivery, isSessionActive, sessionId]);
  useEffect(() => {
    const onVisibility = () => videoGrantRef.current?.setHidden(document.visibilityState === 'hidden');
    const onPageHide = () => videoGrantRef.current?.release('tab_hidden');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      videoGrantRef.current?.detach('call_end');
    };
  }, []);

  // P1: between consent and the check-in, the opening contract, once per
  // participant. With the switch off this is exactly "open the check-in".
  const openCheckInOrContract = () => {
    if (!surfaces.openingContractGate) {
      setIsCheckInOpen(true);
      return;
    }
    // Switch on. If the status has not arrived yet (Start pressed within a
    // moment of the page loading), ask now rather than skip the screen; a
    // failed read answers "not enabled" and the participant goes straight on.
    void (async () => {
      const status = contractStatus ?? (await fetchOpeningContractStatus());
      if (!contractStatus) setContractStatus(status);
      if (openingContractDue(true, status)) setContractMode('first');
      else setIsCheckInOpen(true);
    })();
  };
  const acknowledgeContract = async () => {
    setContractBusy(true);
    // Recorded on the server with its time and the wording version. If that
    // fails the participant is not held up: they are asked again next visit.
    await acknowledgeOpeningContract();
    setContractStatus((prev) => (prev ? { ...prev, acknowledged: true } : prev));
    setContractBusy(false);
    setContractMode(null);
    setIsCheckInOpen(true);
  };

  if (!isClient) {
    // Render a placeholder or nothing on the server
    return null;
  }

  // The chat on screen is a text hand-off (the voice vendor ended the call).
  const handoffChat = isSessionActive && sessionType === 'chat' ? handoff : null;

  return (
    <div
      className="flex flex-col h-dvh bg-gray-50"
      // Hand-off chat only: size the page to the visible area so the on-screen
      // keyboard cannot cover the input or push the crisis lines off screen.
      style={handoffChat && handoffViewportHeight ? { height: `${handoffViewportHeight}px` } : undefined}
    >
      <DemoSwitcher context="bot" />
      {/* Persistent recording indicator - unobtrusive, always visible while a
          recorded session is active (ai-therapist-24). */}
      {isSessionActive && features.session_recording_enabled === true && (
        <div
          className="fixed top-2 right-2 z-50 flex items-center gap-1.5 bg-black/70 text-white text-xs font-medium px-2.5 py-1 rounded-full pointer-events-none"
          role="status"
          aria-label="This session is being recorded"
        >
          <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" aria-hidden="true" />
          Recording
        </div>
      )}
      <Header
        sessionId={sessionId}
        timeRemaining={timeRemaining}
        messagesUnread={messagesUnread}
        onOpenMessages={
          isAuthenticated && !isSessionActive
            ? () => setActiveView((v) => (v === 'messages' ? 'home' : 'messages'))
            : undefined
        }
        messagesOpen={activeView === 'messages'}
        // Only while a hand-off chat, with its own pinned crisis card, is on
        // screen; every ordinary session keeps the full header.
        compact={handoffChat !== null}
      />
      {/* Text hand-off (ai-therapist-356): the crisis lines, pinned above the
          conversation for as long as the hand-off chat is open. Plain links
          from values already in the page: no model, no server, no network. */}
      {handoffChat && (
        <PinnedCrisisCard
          crisisContact={crisisContact}
          kind={handoffChat.kind}
          onMoreResources={() => setToolUI({ kind: 'resource', resourceType: 'all' })}
        />
      )}
      <main className="flex-1 flex flex-col items-center overflow-hidden">
        {/* P2 perception indicator (switch on only): what the assistant can
            hear right now, from the real microphone track. */}
        <PerceptionIndicator snapshot={perception} />
        {/* Themed voice indicator (voice sessions only) */}
        {isSessionActive && sessionType === 'realtime' && (
          <VoiceOrb localStream={localStream} remoteStream={remoteStream} />
        )}
        {/* The assistant's voice is muted on this device: say so where the
            participant is looking, so the session does not seem frozen. */}
        {isSessionActive && sessionType === 'realtime' && speakerMuted && (
          <AgentVoiceMutedNotice onUnmute={() => speakerApi.set(false)} />
        )}
        <div className="w-full flex-1 overflow-y-auto px-4 py-2 sm:p-4">
          {isSessionActive ? (
            <ChatLog
              messages={messages}
              assistantStream={assistantStream}
              onScrollBack={() => recordEngagementEvent('scroll_back')}
              // A hand-off chat opens under the voice captions: jump to its
              // first message even if the participant had scrolled back.
              followLatest={handoffChat !== null}
            />
          ) : activeView === 'messages' && isAuthenticated ? (
            /* Async secure messaging (caseworker portal): not real-time —
               the component carries its own crisis-resources banner. */
            <Messages />
          ) : postSessionData ? (
            <PostSessionScreen
              data={postSessionData}
              onDismiss={() => setPostSessionData(null)}
              // P3 honest endings (switch on only): how this session ended, in
              // place of "Session complete". Never the old heading with the
              // switch on: an ending nobody could resolve says only that,
              // unless this browser saw the session's high-risk crisis
              // signal: then the placeholder is the safety screen with the
              // crisis lines, while the real ending is fetched and if it
              // never arrives (lib/sessionEnding placeholderEnding).
              header={
                surfaces.endingHeader ? (
                  <SessionEndingHeader
                    ending={
                      postSessionData.ending ??
                      placeholderEnding(crisisSeenRef.current.seenIn(postSessionData.sessionId))
                    }
                    crisisContact={crisisContact}
                  />
                ) : undefined
              }
            />
          ) : (
            /* Between-sessions Home (ai-therapist-121): progress, worksheets,
               safety plan for logged-in participants; anonymous users still get
               the plain start prompt. The Start controls below stay outside the
               scroll area, so they are always visible and never blocked. */
            <Home onOpenMessages={() => setActiveView('messages')} messagesUnread={messagesUnread} />
          )}
        </div>
        {/* Text hand-off: one-tap answers to the first message, a "writing a
            reply" line, and the way back to voice once the risk check has
            cleared. Quick replies send as ordinary participant messages. In
            its own block: the controls below size themselves to their box. */}
        {handoffChat && (
          <div className="w-full max-w-4xl px-3 pt-2 sm:px-4">
            <HandoffReplyBar
              quickReplies={handoffChat.quickReplies}
              onQuickReply={(reply) => void sendTextMessage(reply)}
              awaitingReply={handoffAwaitingReply}
              voiceReturnAllowed={handoffChat.voiceReturnAllowed && features.voice_enabled !== false}
              onReturnToVoice={() => void returnToVoice()}
              returningToVoice={returningToVoice}
            />
          </div>
        )}
        <div className="w-full max-w-4xl px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-4">
          {/* Persistent wrap-up notice (ai-therapist-101/112): the transient
              toast was easy to miss; this stays visible until teardown. */}
          {isSessionActive && micLocked && (
            <div
              className="mb-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm text-center px-3 py-2"
              role="status"
            >
              Wrapping up your session... the AI is saying goodbye, and the session will close in a moment.
            </div>
          )}
          {/* Grok Voice link recovery (docs/grok-voice.md section 3): the
              socket dropped and is being re-opened, or the server is
              re-dialling xAI. The session continues once it is back. */}
          {isSessionActive && voiceReconnecting && (
            <div
              className="mb-2 flex items-center justify-center gap-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm px-3 py-2"
              role="status"
            >
              <Loader size={14} className="animate-spin" aria-hidden="true" />
              Reconnecting to your session... your conversation will continue in a moment.
            </div>
          )}
          {/* Delegated-work hint (session.delegation.created). Deliberately
              quiet: it says work started, not that the assistant is about to
              speak about it. Suppressed during wrap-up, which has its own copy. */}
          {isSessionActive && sessionType === 'realtime' && isBackendThinking && !micLocked && (
            <div className="mb-2 flex items-center justify-center gap-2 text-sm text-gray-500" role="status">
              <Loader size={14} className="animate-spin" aria-hidden="true" />
              Thinking...
            </div>
          )}
          {isSessionActive && <SessionEndingNotice ending={isEndingSession} />}
          {/* P3: a start that failed, said plainly (switch on only). */}
          {startFailed && !isSessionActive && <StartFailedNotice onDismiss={() => setStartFailed(false)} />}
          {/* P1: the opening contract can be read again (switch on only). */}
          {!isSessionActive && surfaces.howThisWorksLink && (
            <HowThisWorksLink onOpen={() => setContractMode('reread')} />
          )}
          <SessionControls
            startSession={() => {
              if (consentAccepted) {
                openCheckInOrContract();
              } else {
                setIsConsentOpen(true);
              }
            }}
            stopSession={() => {
              // The participant pressed End (harness PRD P3).
              endCauseRef.current.note('participant_ended');
              return stopSession();
            }}
            isEnding={isEndingSession}
            sendTextMessage={sendTextMessage}
            isSessionActive={isSessionActive}
            localStream={localStream}
            startMicOn={isRecoverySession}
            onOpenSettings={() => setIsSettingsOpen(true)}
            chatEnabled={features.chat_enabled !== false}
            sessionType={sessionType}
            micLocked={micLocked}
            speakerMuted={speakerMuted}
            onToggleSpeaker={sessionType === 'realtime' ? speakerApi.toggle : undefined}
            isConnecting={isConnecting}
            rateLimited={rateLimitInfo.limited}
            rateLimitResetsAt={rateLimitInfo.resetsAt}
          />
        </div>
      </main>

      {/* Guided exercise overlay (launched by AI tool calls). Completion or
          early dismissal is reported so the live model knows when to check in
          instead of guessing from the clock (ai-therapist-112). */}
      <ExerciseOverlay
        exercise={activeExercise}
        onFinish={(status) => {
          const ex = activeExercise;
          setActiveExercise(null);
          if (!ex) return;
          const label =
            ex.type === 'breathing'
              ? 'breathing exercise'
              : ex.type === 'body_scan'
                ? 'body scan'
                : 'grounding exercise';
          void reportToolEvent(
            status === 'completed' ? 'exercise_completed' : 'exercise_dismissed',
            status === 'completed'
              ? `[The participant's ${label} just finished. Check in gently in one short question — ask how they feel now.]`
              : `[The participant closed the ${label} early. Don't push — acknowledge gently and ask what they'd prefer to do instead.]`,
          );
        }}
      />

      {/* Video prototype (stage only, not part of the study): the camera
          question, and while the camera is on the line that says so with its
          off button. Renders nothing unless this call had video negotiated,
          and nothing while any other screen takes precedence. */}
      <VideoGrantPanel
        grant={videoGrant}
        camera={perception?.camera ?? null}
        yielding={videoYieldsTo !== null}
        onAccept={() => void videoGrantRef.current?.accept()}
        onDecline={() => videoGrantRef.current?.decline()}
        onTurnOff={() => videoGrantRef.current?.release('participant_stopped')}
        onDismissNotice={() => videoGrantRef.current?.dismissNotice()}
      />

      {/* A voice screener, worksheet or safety plan the server has not confirmed yet */}
      {isSessionActive && sessionType === 'realtime' && <PendingToolNotice pending={pendingOverlays.length > 0} />}

      {/* Wave-2 tool surfaces: resource card, thought record, journal, recap, safety plan, screeners */}
      <ToolOverlays
        ui={toolUI}
        onClose={() => {
          // Before it leaves the screen: closing a card that lists 988 while
          // it is on screen counts as having seen it; closing it unseen
          // (Escape under another screen) does not, and closing any other
          // overlay says nothing about the crisis card.
          const closing = toolSlotRef.current.shown;
          if (closing?.kind === 'resource') {
            cardDelivery.closed(resourceCardListsCrisisNumbers(closing.resourceType));
          }
          applyToolSlot(closeOverlay(toolSlotRef.current));
        }}
        onShareText={(text) => {
          sendTextMessage(text);
          // Only journal uses onShareText; keep it for "Download my work" (ai-therapist-76).
          if (toolUI?.kind === 'journal') {
            setSessionWriteups((prev) => [...prev, { type: 'journal', label: 'Something I wrote', summary: text }]);
          }
        }}
        onInvisibleMessage={(text) => {
          // Server-side for every session type: chat has no data channel
          // (ai-therapist-118) and a voice session's is locked against
          // instruction appends (ai-therapist-214). reportToolEvent keeps the
          // data-channel append as the fallback where it is still allowed.
          void reportToolEvent('scale_result', text);
        }}
        onToolEvent={(kind, summary) => {
          recordEngagementEvent('tool_event', { kind });
          void reportToolEvent(kind, summary);
        }}
        onLogRecord={(type, message, extras) => {
          logConversation({ sessionId, role: 'user', type, message, extras });
          // Kept for "Download my work" (ai-therapist-76) — participant-entered
          // content only, formatted from the same extras the model receives.
          if (type === 'thought_record') {
            const r = extras as { situation?: string; thought?: string; feeling?: string; balanced_thought?: string };
            setSessionWriteups((prev) => [
              ...prev,
              {
                type: 'thought_record',
                label: 'Thought record',
                summary: [
                  r.situation && `Situation: ${r.situation}`,
                  r.thought && `Automatic thought: ${r.thought}`,
                  r.feeling && `Feeling: ${r.feeling}`,
                  r.balanced_thought && `Balanced thought: ${r.balanced_thought}`,
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            ]);
          } else if (type === 'values_sort') {
            const v = extras as { values?: string[] };
            setSessionWriteups((prev) => [
              ...prev,
              { type: 'values_sort', label: 'Values that matter to me', summary: (v.values ?? []).join(', ') },
            ]);
          } else if (type === 'fear_ladder') {
            const f = extras as { items?: { situation: string; rating: number }[] };
            setSessionWriteups((prev) => [
              ...prev,
              {
                type: 'fear_ladder',
                label: 'My fear ladder (easiest to hardest)',
                summary: (f.items ?? []).map((it, i) => `${i + 1}. ${it.situation} (${it.rating}/10)`).join('\n'),
              },
            ]);
          }
        }}
        sessionId={sessionId}
        agentVoiceMuted={isSessionActive && sessionType === 'realtime' && speakerMuted}
        onUnmuteAgentVoice={() => speakerApi.set(false)}
      />

      {/* The server's crisis card, above every overlay that does not carry the
          crisis numbers, when it could not be shown any other way. Only with
          system_config.crisis_card_redelivery on (ensureCrisisCardOnScreen). */}
      {raisedCrisisCard && (
        <RaisedCrisisCard
          onClose={() => {
            cardDelivery.closed(true); // before it leaves the screen
            setRaisedCrisisCard(false);
          }}
          onUnmuteAgentVoice={
            isSessionActive && sessionType === 'realtime' && speakerMuted ? () => speakerApi.set(false) : undefined
          }
        />
      )}

      {/* Content-filter recovery (incident 2026-09-11). z-[70] — above every
          other overlay, including quiet hours: a participant whose session was
          cut at a crisis disclosure must see this and its resources, not the
          overnight screen and not the post-session screen. Normally up for only
          a few seconds while the voice agent comes back.

          The manual retry is text: the 'failed' stage is only reachable once the
          voice attempts are spent, and offering another would just hang up on
          them again. */}
      {moderationRecovery && (
        <ModerationRecoveryScreen
          stage={moderationRecovery}
          crisisContact={crisisContact}
          onRetry={() => {
            void continueInChat(moderationVoiceSessionIdRef.current);
          }}
        />
      )}

      {/* Quiet hours (ai-therapist-152): overnight blocking screen with crisis
          resources. z-[60] so it sits above the consent overlay (z-50).
          Suppressed while a session is active AND while the post-session
          screen is up — a session that spans 10pm must still get its
          ratings/feedback collected before the overnight screen takes over. */}
      {quietHours?.blocksYou && !isSessionActive && !postSessionData && (
        <QuietHoursScreen startHour={quietHours.startHour} endHour={quietHours.endHour} />
      )}
      {/* paused/withdrawn are start-time gates, so they defer to an in-flight
          session; access_blocked can surface MID-session (the provider
          rejects the very next turn), and leaving the participant staring at
          a dead conversation would be worse than interrupting it. */}
      {studyStatusBlock && (studyStatusBlock === 'access_blocked' || (!isSessionActive && !postSessionData)) && (
        <StudyStatusScreen status={studyStatusBlock} />
      )}

      {sessionLimitBlock && !studyStatusBlock && !isSessionActive && (
        <SessionLimitScreen notice={sessionLimitBlock} onClose={() => setSessionLimitBlock(null)} />
      )}

      {/* Consent screen (IRB requirement) - must accept before check-in/session start */}
      <ConsentScreen
        isOpen={isConsentOpen}
        recordingEnabled={features.session_recording_enabled === true}
        consentVersion={consentVersion}
        body={consentBody}
        reconsentRequired={reconsentRequired}
        onCancel={() => setIsConsentOpen(false)}
        onAccept={() => {
          setConsentAccepted(true);
          setReconsentRequired(false);
          setIsConsentOpen(false);
          openCheckInOrContract();
        }}
      />

      {/* Opening contract (harness PRD P1, switch on only): one screen before
          the first session, beside consent, and again from "How this works". */}
      <OpeningContractScreen
        mode={contractMode}
        busy={contractBusy}
        onAcknowledge={() => void acknowledgeContract()}
        onClose={() => setContractMode(null)}
      />

      {/* Pre-session check-in (optional, skippable) */}
      <PreSessionCheckIn
        isOpen={isCheckInOpen}
        onCancel={() => {
          recordEngagementEvent('checkin_dismissed');
          setIsCheckInOpen(false);
        }}
        onStart={(checkin) => {
          recordEngagementEvent(checkin ? 'checkin_complete' : 'checkin_skip');
          setIsCheckInOpen(false);
          void startSession(checkin);
        }}
      />

      {/* Settings Modal */}
      <SessionSettings
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={sessionSettings}
        onSettingsChange={setSessionSettings}
        disabled={isSessionActive}
      />

      {signedOutNotice && <AccountSignedOutScreen notice={signedOutNotice} crisisLine={crisisContact} />}

      {/* Toast Notifications */}
      <ToastContainer />
      <BugReport />
    </div>
  );
}
