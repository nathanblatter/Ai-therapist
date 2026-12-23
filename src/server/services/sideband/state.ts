// What the sideband keeps for each live session, and the types callers share.
import type WebSocket from 'ws';
import type { DelegationWatch } from './delegation.js';
import type { TranscriptAssembler } from './transcriptAssembler.js';

/**
 * How a GPT-Live session hands work to a backend (see buildLiveSessionConfig).
 * 'responses' is every ordinary session: a Responses backend owns the clinical
 * prompt and the tools. 'client' is a crisis RECOVERY session, which runs with
 * no backend and no tools by design, so it has no `session.delegation.responses`
 * to update.
 */
export type LiveDelegationMode = 'responses' | 'client';

/**
 * Thrown instead of sending a `session.delegation.responses` update to a
 * client-delegated (recovery) session. The Live API rejects that update with
 * "Missing required parameter: session.delegation.type" (ai-therapist-282), and
 * the rejection arrives asynchronously as a data-channel error the caller never
 * sees, so refusing up front is the only way to report it honestly.
 */
export class LiveDelegationUnsupportedError extends Error {
  readonly code = 'live_delegation_unsupported' as const;
  constructor(
    readonly sessionId: string,
    readonly operation: string,
  ) {
    super(
      `${operation} is unavailable on a crisis recovery session: it runs without a backend or tools by design. ` +
        'Use End Session to end it.',
    );
    this.name = 'LiveDelegationUnsupportedError';
  }
}

/** Per-session mutable state for a Live sideband. */
export interface LiveSessionState {
  ws: WebSocket;
  liveSessionId: string;
  apiKey: string;
  model: string;
  backendModel: string;
  /** Fixed at session creation; carried across reconnects. */
  delegationMode: LiveDelegationMode;
  userTranscript: TranscriptAssembler;
  assistantTranscript: TranscriptAssembler;
  /**
   * Function calls collected from nested response.output_item.done, keyed by
   * call_id. The delegation guide is emphatic that the terminal lifecycle
   * snapshot deliberately reports `output: []` — an empty terminal output list
   * does NOT mean there are no pending calls. The only reliable source is the
   * per-item done events, so they are accumulated here.
   */
  pendingCalls: Map<string, { name: string; args: string; delegationId: string | null; startedAt: number }>;
  /** Backend response ids already metered, so a replayed event can't double-bill. */
  meteredResponses: Set<string>;
  /**
   * Delegation timing, keyed by delegation id: when GPT-Live handed the turn to
   * the backend and when the backend's first text arrived. In voice the
   * participant waits on exactly this interval, so it is what a backend model
   * change has to be judged on. Logged per backend response; see
   * logDelegationTiming.
   */
  delegationTimings: Map<string, { startedAt: number; firstTextAt: number | null }>;
  /** Delegations watched for an answer, keyed by delegation id. See DELEGATION_STALL_MS. */
  delegationWatches: Map<string, DelegationWatch>;
  /** Quiet period before a delegation counts as stalled; set from the backend's reasoning effort in handleOpen. */
  delegationStallMs: number;
  /** A study session with a research team and consent form to point to. False until known. */
  studyContact: boolean;
  /** When the newest risk or safety steer (clinicalSteerKind 'risk') was delivered (0 = none). */
  lastRiskSteerAt: number;
  /** When the newest other clinical steer (time limit, minor safeguard) was delivered (0 = none). */
  lastOtherSteerAt: number;
  /** Pending "a delegation may have been created while we were away" answer (recovery reconnect). */
  reconnectGapTimer: NodeJS.Timeout | null;
  /** Latest cumulative voice seconds from session.usage.updated. */
  lastUsageSeconds: number;
  peakContextRatio: number;
  /** Set once session.closed arrives; final usage is confirmed. */
  finalized: boolean;
  keepalive: NodeJS.Timeout | null;
  phaseTimers: NodeJS.Timeout[];
  /** True once any assistant speech has been transcribed on this attach. */
  assistantSpoke: boolean;
  /** Arrival time of the newest assistant / participant transcript fragment (0 = none). */
  lastAssistantDeltaAt: number;
  lastUserDeltaAt: number;
  /** Arrival time of the first fragment of the participant turn being assembled (0 = none). */
  userTurnFirstDeltaAt: number;
  /** Pending "you went silent after a steer" checks. */
  steerResumeTimers: NodeJS.Timeout[];
  /**
   * This state was built by the route's opening attach (connectAndWait), not
   * by a reconnect or a post-deploy reattach. Unlike `initialAttach` it is
   * never cleared. The recovery speak-first watchdog arms only on it: a
   * sideband that rejoins a recovery conversation already in progress must
   * never tell the model to announce "I'm back" in the middle of it.
   */
  openingAttach: boolean;
  /** Recovery sessions only: pending "you have not spoken yet" re-nudges. */
  speakFirstTimers: NodeJS.Timeout[];
  /** Mid-session re-grounding interval (config-gated, off by default). */
  regrounding: NodeJS.Timeout | null;
  /** Pending restore of delegation tool_choice after an admin-forced tool. */
  toolChoiceReset: NodeJS.Timeout | null;
  /** The tool an admin-forced tool_choice is pinned to, while it is pinned. */
  toolChoicePin: string | null;
  /** The tool names this session was minted with, once read (resolveOfferedTools).
   *  Null until the first tool call on this attachment. */
  offeredTools: Set<string> | null;
  /**
   * Per-role turn counters, used to mint a transcript row id that is stable
   * within a turn and distinct between turns. See emitTranscript.
   */
  userTurnIndex: number;
  assistantTurnIndex: number;
  /**
   * Which attach this state belongs to. A reconnect builds fresh state with the
   * turn counters back at 0, so the sequence disambiguates transcript row ids
   * across attaches. See emitTranscript.
   */
  attachSeq: number;
  reconnectAttempts: number;
  /**
   * True while this is the OPENING attach driven by connectAndWait, and cleared
   * the moment the socket opens.
   *
   * During that window connectAndWait owns the outcome: it retries with backoff
   * and, if every attempt fails, the route hangs the OpenAI session up, marks
   * the session ended and tells the participant. The autonomous failure paths
   * (reconnect scheduling, failClosedUnmonitored) must stay out of it — they
   * would race the retry loop with a second socket and page the on-call about
   * a "lost monitoring connection" for a session in which nobody has spoken.
   */
  initialAttach: boolean;
}

/**
 * A second voice backend that owns some sessions and answers the same control
 * surface (docs/grok-voice.md). The GPT-Live manager is what every call site
 * imports — crisisIntervention, sessionLifecycle, toolRegistry, the admin
 * routes, index.ts — so rather than rewriting ~20 call sites and their test
 * mocks, a delegate registers here and each public method forwards to it for
 * the sessions it owns. Registration happens once at startup (index.ts); in
 * unit tests nothing registers and behaviour is exactly as before.
 */
export interface VoiceSidebandDelegate {
  /** Does this backend own the session (attached, connecting, or closing)? */
  owns(sessionId: string): boolean;
  isConnected(sessionId: string): boolean;
  getActiveConnections(): string[];
  tryInject(sessionId: string, role: 'system' | 'user', text: string, respond: boolean): Promise<boolean>;
  injectMessage(sessionId: string, role: 'system' | 'user', text: string, respond: boolean): Promise<void>;
  updateSession(sessionId: string, updates: Record<string, unknown>): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  createResponse(sessionId: string, response?: Record<string, unknown>): Promise<void>;
  triggerTool(sessionId: string, toolName: string, args?: Record<string, unknown>): Promise<void>;
  disconnect(sessionId: string, opts?: { graceMs?: number }): Promise<void>;
  shutdown(): Promise<void>;
  /**
   * Does this backend know the session's vendor call is over (it ended the
   * call, or its upstream closed and is not being re-dialled)? Asked for
   * sessions it no longer owns too. Optional: absent means "not known".
   */
  callFinished?(sessionId: string): boolean;
}
