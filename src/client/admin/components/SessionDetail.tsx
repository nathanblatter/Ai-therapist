import { useState, useEffect, useRef } from 'react';
import {
  X,
  AlertTriangle,
  Eye,
  FileText,
  Link2,
  Check,
  Clock,
  Download,
  Info,
  List,
  MessageSquare,
  Lock,
} from 'react-feather';
import {
  describeTrack,
  trackDataMissingNotice,
  type TrackData,
  type TrackDataStatus,
  type TrackSummary,
} from '../utils/recordingTrackData';
import ConversationBubble from './ConversationBubble';
import SessionInsightsPanel from './SessionInsightsPanel';
import SessionEvalPanel from './SessionEvalPanel';
import SessionAlliancePanel from './SessionAlliancePanel';
import SessionFeaturesPanel from './SessionFeaturesPanel';
import RiskTimeline from './RiskTimeline';
import SessionIntegrityPanel from './SessionIntegrityPanel';
import SessionTrace from './SessionTrace';
import SessionCrisisEvents from './SessionCrisisEvents';
import CrisisCardDelivery from './CrisisCardDelivery';
import SessionHandoffLinks from './SessionHandoffLinks';
import SessionConfigRecord from './SessionConfigRecord';
import RiskCheckLadder from './RiskCheckLadder';
import { useSocket } from '../hooks/useSocket';
import useAuth from '../hooks/useAuth';
import { createFeedOrder } from '../lib/staffFeedOrder';
import { SIDEBAND_FEED_GROUP } from '../utils/sidebandConnections';
import { toast } from '../../shared/components/Toast';
import { deleteJson, getJson, postJson, HttpError } from '../../shared/http';
import { formatDateTime } from '../../shared/format';
import { severityBadgeClass } from '../../shared/severity';
import { LiveJoinDeniedNotice, RawDerivedWithheldNote, redactionGateBannerText } from './RedactionWithheld';
import { MONITORING_DUTY_CHANGED_EVENT } from './MonitoringDutyToggle';
import type { RedactionWithheldMarker, ResearcherGateInfo } from '../../../shared/researcherRedactionGate';
import type { ProgramClientConfig } from '../../../shared/programProfiles';

interface Message {
  message_id: string;
  session_id: string;
  role: string;
  message_type: string;
  message: string;
  created_at: string;
  extras?: Record<string, unknown>;
  content?: string;
  content_redacted?: string;
  /** Server flag: raw content wiped by retention, `message` is the redacted copy. */
  content_wiped?: boolean;
  /** Researcher redaction gate: why this row's text is withheld. */
  redaction_hold?: string | null;
}

interface RedactionStatus {
  status: 'complete' | 'partial' | 'pending' | 'no_content';
  total: number;
  redacted: number;
  pending: number;
}

/** GET /admin/api/sessions/:id */
interface SessionBundle {
  session: Session;
  messages: Message[];
  feedback?: SessionFeedback | null;
  cost?: SessionCost | null;
  /** Present only when the researcher redaction gate applies to the caller. */
  redaction_gate?: ResearcherGateInfo | null;
}

interface Session {
  session_id?: string;
  session_name?: string;
  user_id?: number | null;
  username?: string;
  status?: string;
  created_at?: string;
  ended_at?: string;
  sideband_connected?: boolean;
  openai_call_id?: string;
  crisis_flagged?: boolean;
  crisis_severity?: string;
  crisis_risk_score?: number | null;
  crisis_flagged_at?: string | null;
  crisis_flagged_by?: string | null;
  checkin?: { mood?: number; topic?: string; goal?: string } | null;
  is_demo?: boolean;
  /** Researcher redaction gate: free text on the session row (its title, the
   *  goal, the check-in's wording) that was not sent. */
  redaction_withheld?: RedactionWithheldMarker | null;
}

// One card, two uses (caseworker portal, spec section 4): the caseworker
// "summary view" notice (session detail is transcript-tier, so caseworkers
// see profile-side summaries instead) and the sandbox empty-transcript state
// (only showcase sessions are seeded with transcripts).
/** One line of numbers under a recording track (ai-therapist-384). */
function TrackDataLine({ summary, showMuted }: { summary: TrackSummary; showMuted: boolean }) {
  const { text, tone } = describeTrack(summary, { showMuted });
  const Icon = tone === 'ok' ? Check : tone === 'gaps' ? AlertTriangle : Info;
  const color = tone === 'gaps' ? 'text-amber-700' : 'text-gray-500';
  return (
    <p className={`mt-1 flex items-center gap-1 text-xs ${color}`}>
      <Icon size={12} aria-hidden="true" className="shrink-0" />
      <span>{text}</span>
    </p>
  );
}

function TranscriptNoticeCard({ variant }: { variant: 'caseworker-summary' | 'sandbox-empty' }) {
  const isCaseworker = variant === 'caseworker-summary';
  const Icon = isCaseworker ? Eye : FileText;
  return (
    <div className="my-6 mx-auto max-w-lg rounded-lg border border-blue-200 bg-blue-50 p-5 text-center">
      <Icon size={22} className="mx-auto mb-2 text-blue-500" aria-hidden="true" />
      <h3 className="text-sm font-semibold text-blue-900">
        {isCaseworker ? 'Summary view' : 'No transcript for this session'}
      </h3>
      <p className="mt-1 text-sm text-blue-800">
        {isCaseworker
          ? 'Your role sees AI summaries and safety signals for this client. The full transcript is available to the treating therapist.'
          : 'This synthetic sandbox session was seeded without a transcript. Open one of the client’s showcase sessions to see a full conversation; summaries and signals above are populated for every session.'}
      </p>
    </div>
  );
}

/** Socket events that change whether this session is open for crisis response. */
const CRISIS_CHANGE_EVENTS = ['session:crisis-detected', 'session:crisis-flagged', 'session:crisis-unflagged'] as const;
/** How long after a crisis event the session is read a second time. */
const CRISIS_RECHECK_MS = 5_000;

// Researcher redaction gate (harness PRD R3): which view of the session this
// is, on what basis, and how much of it is withheld.
function RedactionGateBanner({ gate }: { gate: ResearcherGateInfo }) {
  const text = redactionGateBannerText(gate);
  return (
    <div
      className="mb-4 flex items-start gap-2 bg-blue-50 border border-blue-200 text-blue-900 px-4 py-3 rounded text-sm"
      data-testid="redaction-gate-banner"
    >
      <Lock size={16} aria-hidden="true" className="shrink-0 mt-0.5" />
      <span>{text}</span>
    </div>
  );
}

// Post-session feedback (ai-therapist-25b) shown in Session Detail.
interface SessionFeedback {
  helpfulness_rating: number | null;
  ease_rating: number | null;
  would_return_rating: number | null;
  comments: string | null;
  created_at: string;
  /** Researcher redaction gate: a comment exists and was not sent. */
  redaction_withheld?: RedactionWithheldMarker | null;
}

// Per-session cost/token summary (ai-therapist-25c) shown in Session Detail.
interface SessionCost {
  realtime_minutes: number | null;
  calls_by_purpose: { insights: number; redaction: number; crisis: number };
  tokens_in: number;
  tokens_out: number;
  estimated_cost_usd: number;
  /** Metered voice cost across both eras (Realtime tokens + GPT-Live/Grok duration). */
  voice_cost_usd?: number;
  live_seconds?: number;
}

interface SessionDetailProps {
  sessionId: string;
  onClose: () => void;
  isEditMode?: boolean;
  /** Open the trace on this event (a deep link: #session=<id>&event=<event id>). */
  initialTraceEventId?: string | null;
  orgProgram?: ProgramClientConfig | null;
}

interface NewMessagesData {
  sessionId: string;
  messages: Message[];
}

interface SessionStatusData {
  status: string;
}

interface SidebandData {
  sessionId: string;
  error?: string;
}

interface InstructionsUpdatedData {
  sessionId: string;
  updatedBy: string;
}

interface FlagCrisisResponse {
  severity: string;
  riskScore: number;
  flaggedAt: string;
  flaggedBy: string;
}

export default function SessionDetail({
  sessionId,
  onClose,
  isEditMode = false,
  initialTraceEventId = null,
  orgProgram = null,
}: SessionDetailProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editedContent, setEditedContent] = useState('');
  const { role: userRole, isSandbox: viewerIsSandbox } = useAuth();
  const caseworkerFullTranscript =
    userRole === 'caseworker' &&
    orgProgram?.staffModel === 'caseworker_led' &&
    orgProgram?.caseworkerTranscriptAccess === 'full';
  const caseworkerSummaryOnly = userRole === 'caseworker' && !caseworkerFullTranscript;
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [adminMessage, setAdminMessage] = useState('');
  const [messageType, setMessageType] = useState('visible'); // 'visible' or 'invisible'
  const [sendingMessage, setSendingMessage] = useState(false);
  const [sidebandConnected, setSidebandConnected] = useState(false);
  const feedOrderRef = useRef(createFeedOrder());
  const [showInstructionsModal, setShowInstructionsModal] = useState(false);
  const [newInstructions, setNewInstructions] = useState('');
  const [updatingInstructions, setUpdatingInstructions] = useState(false);
  const [filterToolCalls, setFilterToolCalls] = useState(false);
  const [showFlagModal, setShowFlagModal] = useState(false);
  const [flagSeverity, setFlagSeverity] = useState('medium');
  const [flagNotes, setFlagNotes] = useState('');
  const [flagging, setFlagging] = useState(false);
  const [recording, setRecording] = useState<{
    url: string;
    durationMs: number | null;
    participantTrack: { url: string } | null;
    trackData: TrackData | null;
    trackDataStatus?: TrackDataStatus;
  } | null>(null);
  const [redactionStatus, setRedactionStatus] = useState<RedactionStatus | null>(null);
  const [feedback, setFeedback] = useState<SessionFeedback | null>(null);
  const [cost, setCost] = useState<SessionCost | null>(null);
  const [redactionGate, setRedactionGate] = useState<ResearcherGateInfo | null>(null);
  // Bumped whenever what this viewer may see of the session can have changed:
  // a duty declaration, or a crisis flag landing on (or leaving) this session.
  // The transcript is read again and the live room joined again.
  const [dutyVersion, setDutyVersion] = useState(0);
  // The server refused the live room (researcher redaction gate): said on the
  // page, with the control that changes it, instead of a view that silently
  // never updates.
  // Keyed by session and version, so a refusal stops showing as soon as
  // either changes (the room is then asked for again) and does not flicker
  // when this effect re-runs for another reason.
  const [deniedJoinKey, setDeniedJoinKey] = useState<string | null>(null);
  const liveJoinDenied = deniedJoinKey === `${sessionId}:${dutyVersion}`;
  const loadedSessionRef = useRef<string | null>(null);
  const crisisRecheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (crisisRecheckTimer.current) clearTimeout(crisisRecheckTimer.current);
    },
    [sessionId],
  );
  // Trace or the older panels and transcript (harness S1). Null: not chosen
  // yet, so the default below applies once the session has loaded.
  const [chosenView, setChosenView] = useState<'trace' | 'record' | null>(initialTraceEventId ? 'trace' : null);
  const [recordOpened, setRecordOpened] = useState(false);

  // The trace shows conversation content, so it is offered to the roles the
  // transcript is (the server enforces the same). An ended session opens on
  // the trace; a live one on the transcript, which is what live monitoring
  // needs. The older panels load when their tab is first opened.
  const canTrace = userRole === 'therapist' || userRole === 'researcher';
  const view: 'trace' | 'record' = !canTrace
    ? 'record'
    : (chosenView ?? (session && session.status !== 'active' ? 'trace' : 'record'));
  useEffect(() => {
    if (view === 'record' && !loading) setRecordOpened(true);
  }, [view, loading]);
  const panelsReady = !loading && (view === 'record' || recordOpened);

  // Researcher redaction gate (harness PRD R3): which view this is and why, a
  // refused live room, and the session row's withheld fields. Shown over the
  // transcript and over the trace. All absent with the gate off.
  const gateNotices = loading ? null : (
    <>
      {redactionGate && <RedactionGateBanner gate={redactionGate} />}
      {liveJoinDenied && session?.status === 'active' && <LiveJoinDeniedNotice />}
      <RawDerivedWithheldNote marker={session?.redaction_withheld} />
    </>
  );

  const { socket } = useSocket();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const instructionsTextareaRef = useRef<HTMLTextAreaElement>(null);
  const severitySelectRef = useRef<HTMLSelectElement>(null);

  const fetchRedactionStatus = async () => {
    try {
      const data = await getJson<RedactionStatus>(`/admin/api/sessions/${sessionId}/redaction-status`);
      setRedactionStatus({ status: data.status, total: data.total, redacted: data.redacted, pending: data.pending });
    } catch (err) {
      if (err instanceof HttpError) return;
      console.error('Failed to fetch redaction status:', err);
    }
  };

  useEffect(() => {
    const fetchSession = async () => {
      // A re-read of the session already on screen (duty changed, a crisis
      // flag landed) keeps the transcript visible while it loads.
      setLoading(loadedSessionRef.current !== sessionId);
      setError(null);

      try {
        const data = await getJson<SessionBundle>(`/admin/api/sessions/${sessionId}`, {
          fallback: 'Failed to fetch session details',
        });
        setMessages(data.messages);
        setSession(data.session);
        setFeedback(data.feedback ?? null);
        setCost(data.cost ?? null);
        setRedactionGate(data.redaction_gate ?? null);
        loadedSessionRef.current = sessionId;

        // Initialize sideband connection status from session data
        if (data.session?.sideband_connected) {
          setSidebandConnected(true);
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    };

    fetchSession();
    fetchRedactionStatus();
    // dutyVersion: declaring or ending safety-monitoring duty changes what
    // this view may show, so it is read again (harness PRD R3).
  }, [sessionId, dutyVersion]);

  useEffect(() => {
    const onDutyChanged = () => setDutyVersion((v) => v + 1);
    window.addEventListener(MONITORING_DUTY_CHANGED_EVENT, onDutyChanged);
    return () => window.removeEventListener(MONITORING_DUTY_CHANGED_EVENT, onDutyChanged);
  }, []);

  // Load the session recording once it's available (ready only after the
  // session ends and the audio is uploaded to object storage).
  useEffect(() => {
    let cancelled = false;
    const fetchRecording = async () => {
      try {
        const info = await getJson<{
          available: boolean;
          url: string;
          durationMs: number | null;
          participantTrack?: { url: string } | null;
          trackData?: TrackData | null;
          trackDataStatus?: TrackDataStatus;
        }>(`/admin/api/sessions/${sessionId}/recording-info`);
        if (!cancelled) {
          setRecording(
            info.available
              ? {
                  url: info.url,
                  durationMs: info.durationMs,
                  participantTrack: info.participantTrack ?? null,
                  trackData: info.trackData ?? null,
                  trackDataStatus: info.trackDataStatus,
                }
              : null,
          );
        }
      } catch {
        /* no recording yet */
      }
    };
    fetchRecording();
    return () => {
      cancelled = true;
    };
  }, [sessionId, session?.status]);

  // Track scroll position for smart scroll
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      const atBottom = scrollHeight - scrollTop - clientHeight < 50;
      setIsAtBottom(atBottom);
    };

    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, []);

  // Socket.io real-time updates
  useEffect(() => {
    if (!socket || !sessionId) return;

    // Join session room. The server answers a refused join with
    // session:join-denied (researcher redaction gate); nothing comes back for
    // an accepted one.
    socket.emit('session:join', { sessionId });

    const handleJoinDenied = (data: { sessionId?: string }) => {
      if (data?.sessionId === sessionId) setDeniedJoinKey(`${sessionId}:${dutyVersion}`);
    };
    // A crisis flag landing on this session opens it for response, and one
    // being removed closes it again: read the transcript again and ask for
    // the live room again, so a view opened a moment too early recovers
    // without the reader closing and reopening it.
    const handleCrisisChange = (data: { sessionId?: string }) => {
      if (data?.sessionId !== sessionId) return;
      setDutyVersion((v) => v + 1);
      // And once more a few seconds later: the alert can reach this page
      // before the flag (or the risk row) it announces has been written.
      if (crisisRecheckTimer.current) clearTimeout(crisisRecheckTimer.current);
      crisisRecheckTimer.current = setTimeout(() => {
        crisisRecheckTimer.current = null;
        setDutyVersion((v) => v + 1);
      }, CRISIS_RECHECK_MS);
    };

    const handleNewMessages = (data: NewMessagesData) => {
      if (data.sessionId === sessionId) {
        console.log(`Received ${data.messages.length} new messages`);

        // Therapists (and caseworkers in caseworker-led full-transcript orgs)
        // see raw content; researchers see raw content while the session is
        // active and the redacted column once it has ended.
        const showUnredacted = userRole === 'therapist' || caseworkerFullTranscript || session?.status === 'active';
        const processedMessages: Message[] = data.messages.map((msg: Message) => ({
          ...msg,
          message: (showUnredacted ? msg.content : msg.content_redacted) ?? msg.message,
        }));

        setMessages((prev) => [...prev, ...processedMessages]);

        // Smart scroll: only if user is at bottom
        if (isAtBottom) {
          setTimeout(() => {
            messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
          }, 100);
        }
      }
    };

    // Redaction now runs once per session at session end. When it completes,
    // refetch so researchers' redacted view picks up the populated content.
    const handleSessionRedactionComplete = (data: { sessionId: string; count: number }) => {
      if (data.sessionId !== sessionId) return;
      console.log(`Session redaction completed (${data.count} messages); refreshing`);
      getJson<SessionBundle>(`/admin/api/sessions/${sessionId}`)
        .then((d) => {
          if (d?.messages) setMessages(d.messages);
        })
        .catch((err) => console.error('Failed to refresh after redaction:', err));
      fetchRedactionStatus();
    };

    const handleSessionStatus = (data: SessionStatusData) => {
      if (data.status === 'ended') {
        setSession((prev) => (prev ? { ...prev, status: 'ended' } : prev));
      }
    };

    // Ordered (lib/staffFeedOrder.ts): a late copy of a disconnect must not
    // undo the reconnect that followed it.
    const handleSidebandConnected = (data: SidebandData) => {
      if (data.sessionId === sessionId) {
        if (!feedOrderRef.current.accept(SIDEBAND_FEED_GROUP, sessionId, data)) return;
        console.log('Sideband connected:', data);
        setSidebandConnected(true);
        setSession((prev) => (prev ? { ...prev, sideband_connected: true } : prev));
      }
    };

    const handleSidebandDisconnected = (data: SidebandData) => {
      if (data.sessionId === sessionId) {
        if (!feedOrderRef.current.accept(SIDEBAND_FEED_GROUP, sessionId, data)) return;
        console.log('Sideband disconnected:', data);
        setSidebandConnected(false);
        setSession((prev) => (prev ? { ...prev, sideband_connected: false } : prev));
      }
    };

    const handleSidebandError = (data: SidebandData) => {
      if (data.sessionId === sessionId) {
        console.error('Sideband error:', data.error);
      }
    };

    const handleInstructionsUpdated = (data: InstructionsUpdatedData) => {
      if (data.sessionId === sessionId) {
        console.log('Instructions updated by:', data.updatedBy);
        toast.info(`Instructions updated by ${data.updatedBy}`);
      }
    };

    socket.on('session:join-denied', handleJoinDenied);
    for (const event of CRISIS_CHANGE_EVENTS) socket.on(event, handleCrisisChange);
    socket.on('messages:new', handleNewMessages);
    socket.on('session:redaction-complete', handleSessionRedactionComplete);
    socket.on('session:status', handleSessionStatus);
    socket.on('sideband:connected', handleSidebandConnected);
    socket.on('sideband:disconnected', handleSidebandDisconnected);
    socket.on('sideband:error', handleSidebandError);
    socket.on('session:instructions-updated', handleInstructionsUpdated);

    return () => {
      socket.emit('session:leave', { sessionId });
      socket.off('session:join-denied', handleJoinDenied);
      for (const event of CRISIS_CHANGE_EVENTS) socket.off(event, handleCrisisChange);
      socket.off('messages:new', handleNewMessages);
      socket.off('session:redaction-complete', handleSessionRedactionComplete);
      socket.off('session:status', handleSessionStatus);
      socket.off('sideband:connected', handleSidebandConnected);
      socket.off('sideband:disconnected', handleSidebandDisconnected);
      socket.off('sideband:error', handleSidebandError);
      socket.off('session:instructions-updated', handleInstructionsUpdated);
    };
    // dutyVersion: the live room is joined again after a duty declaration
    // (a join made before it was denied).
  }, [socket, sessionId, isAtBottom, userRole, session?.status, dutyVersion]);

  // Handle Escape key and auto-focus for Update Instructions modal
  useEffect(() => {
    if (!showInstructionsModal) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowInstructionsModal(false);
        setNewInstructions('');
      }
    };

    // Auto-focus textarea
    if (instructionsTextareaRef.current) {
      instructionsTextareaRef.current.focus();
    }

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [showInstructionsModal]);

  // Handle Escape key and auto-focus for Flag Crisis modal
  useEffect(() => {
    if (!showFlagModal) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowFlagModal(false);
        setFlagNotes('');
        setFlagSeverity('medium');
      }
    };

    // Auto-focus severity select
    if (severitySelectRef.current) {
      severitySelectRef.current.focus();
    }

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [showFlagModal]);

  const handleExport = async (format: string) => {
    try {
      const response = await fetch(`/admin/api/export?format=${format}&sessionId=${sessionId}`);
      if (!response.ok) throw new Error('Failed to export session');

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `session-${sessionId}-export.${format}`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (err: unknown) {
      toast.error(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleEditMessage = (messageId: string, currentContent: string) => {
    setEditingMessageId(messageId);
    setEditedContent(currentContent);
  };

  const handleSaveMessage = async (messageId: string) => {
    if (!editedContent.trim()) {
      setError('Message content cannot be empty');
      return;
    }

    try {
      const { message: updatedMessage } = await postJson<{ message: Message }>(
        `/admin/api/messages/${messageId}`,
        { content: editedContent },
        { method: 'PUT', fallback: 'Failed to update message' },
      );

      // Update local state - server returns message in same format as initial fetch
      setMessages(
        messages.map((msg) =>
          msg.message_id === messageId
            ? { ...msg, message: updatedMessage.message, extras: updatedMessage.extras }
            : msg,
        ),
      );

      setEditingMessageId(null);
      setEditedContent('');
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteMessage = async (messageId: string) => {
    if (!window.confirm('Are you sure you want to delete this message?')) {
      return;
    }

    try {
      await deleteJson(`/admin/api/messages/${messageId}`, undefined, { fallback: 'Failed to delete message' });

      // Remove from local state
      setMessages(messages.filter((msg) => msg.message_id !== messageId));
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditedContent('');
  };

  const handleSendAdminMessage = () => {
    if (!adminMessage.trim()) {
      toast.error('Please enter a message');
      return;
    }

    if (!socket) {
      toast.error('Not connected to server. Please refresh the page.');
      return;
    }

    setSendingMessage(true);

    // Send message via Socket.io
    socket.emit('admin:sendMessage', {
      sessionId,
      message: adminMessage.trim(),
      messageType,
    });

    // Add to local messages for immediate feedback (only for visible messages)
    if (messageType === 'visible') {
      const newMessage = {
        message_id: `temp-${Date.now()}`,
        session_id: sessionId,
        role: 'system',
        message_type: `admin_${messageType}`,
        message: `[Message from you]: ${adminMessage.trim()}`,
        created_at: new Date().toISOString(),
        extras: { admin_sent: true },
      };
      setMessages((prev) => [...prev, newMessage]);
    }

    // Clear input and reset state
    setAdminMessage('');
    setSendingMessage(false);

    // Show confirmation
    const typeText = messageType === 'visible' ? 'Message sent to user' : 'Invisible prompt sent to AI';
    console.log(`${typeText}: ${adminMessage.trim()}`);
  };

  const handleUpdateInstructions = async () => {
    if (!newInstructions.trim()) {
      toast.error('Please enter instructions');
      return;
    }

    setUpdatingInstructions(true);

    try {
      await postJson(`/admin/api/sessions/${sessionId}/update-instructions`, { instructions: newInstructions });
      toast.success('Instructions updated successfully!');
      setShowInstructionsModal(false);
      setNewInstructions('');
    } catch (error: unknown) {
      if (error instanceof HttpError) {
        toast.error(`Failed to update instructions: ${error.message}`);
        return;
      }
      console.error('Error updating instructions:', error);
      toast.error('Error updating instructions');
    } finally {
      setUpdatingInstructions(false);
    }
  };

  const handleFlagCrisis = async () => {
    if (!flagSeverity) {
      toast.error('Please select a severity level');
      return;
    }

    setFlagging(true);

    try {
      const data = await postJson<FlagCrisisResponse>(`/admin/api/sessions/${sessionId}/crisis/flag`, {
        severity: flagSeverity,
        notes: flagNotes,
      });
      // Update local session state
      setSession((prev) =>
        prev
          ? {
              ...prev,
              crisis_flagged: true,
              crisis_severity: data.severity,
              crisis_risk_score: data.riskScore,
              crisis_flagged_at: data.flaggedAt,
              crisis_flagged_by: data.flaggedBy,
            }
          : prev,
      );
      setShowFlagModal(false);
      setFlagNotes('');
      toast.success(`Session flagged as ${flagSeverity} risk`);
    } catch (error: unknown) {
      if (error instanceof HttpError) {
        toast.error(`Failed to flag session: ${error.message}`);
        return;
      }
      console.error('Error flagging crisis:', error);
      toast.error('Error flagging session');
    } finally {
      setFlagging(false);
    }
  };

  // Graceful crisis end (ai-therapist-112): the AI shares resources and closes
  // warmly over the sideband, with a server-side hard end as backstop —
  // contrast with the abrupt remote end.
  const handleCrisisWindDown = async () => {
    if (
      !window.confirm(
        'Ask the AI to share crisis resources, close warmly, and end this session? It will be force-ended after 75 seconds if the wrap-up does not complete.',
      )
    ) {
      return;
    }
    try {
      const data = await postJson<{ message?: string }>(`/admin/api/sessions/${sessionId}/crisis/wind-down`);
      toast.success(data.message || 'Wind-down initiated');
    } catch (error: unknown) {
      if (error instanceof HttpError) {
        toast.error(`Failed to start wind-down: ${error.message}`);
        return;
      }
      console.error('Error initiating crisis wind-down:', error);
      toast.error('Error initiating crisis wind-down');
    }
  };

  const handleUnflagCrisis = async () => {
    const confirmMessage = 'Are you sure you want to remove the crisis flag from this session?';

    if (!window.confirm(confirmMessage)) {
      return;
    }

    try {
      await deleteJson(`/admin/api/sessions/${sessionId}/crisis/flag`, { notes: 'Manually unflagged via admin panel' });
      // Update local session state
      setSession((prev) =>
        prev
          ? {
              ...prev,
              crisis_flagged: false,
              crisis_severity: undefined,
              crisis_risk_score: null,
              crisis_flagged_at: null,
              crisis_flagged_by: null,
            }
          : prev,
      );
      toast.success('Crisis flag removed');
    } catch (error: unknown) {
      if (error instanceof HttpError) {
        toast.error(`Failed to unflag session: ${error.message}`);
        return;
      }
      console.error('Error unflagging crisis:', error);
      toast.error('Error unflagging session');
    }
  };

  // Filter messages for display
  const displayMessages = filterToolCalls
    ? messages.filter((msg) => msg.message_type === 'tool_call' || msg.message_type === 'tool_response')
    : messages;

  return (
    <div
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="session-detail-title"
    >
      <div className="bg-white w-full max-w-4xl h-full sm:h-5/6 sm:rounded-lg shadow-xl flex flex-col sheet-safe-bottom">
        <header className="bg-navy text-white p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:pt-4 flex justify-between items-start sm:rounded-t-lg">
          <div className="flex-1">
            <div className="flex items-center gap-3">
              <h2 id="session-detail-title" className="text-xl font-bold">
                {session?.session_name || 'Session Details'}
              </h2>
              {session?.crisis_flagged && (
                <span
                  className={`px-3 py-1 rounded text-sm font-semibold uppercase flex items-center gap-1 ${severityBadgeClass(session.crisis_severity, { solid: true, pulseHigh: true })}`}
                >
                  <AlertTriangle size={16} />
                  {session.crisis_severity} RISK
                </span>
              )}
            </div>
            <p className="text-xs text-gray-300 mt-1 font-mono">{sessionId}</p>
            {session?.crisis_flagged && (
              <div className="mt-2 text-xs bg-red-900 bg-opacity-30 px-3 py-2 rounded">
                <div>
                  <strong>Risk Score:</strong> {session.crisis_risk_score}/100
                </div>
                <div>
                  <strong>Flagged by:</strong> {session.crisis_flagged_by}
                </div>
                <div>
                  <strong>Flagged at:</strong>{' '}
                  {session.crisis_flagged_at ? new Date(session.crisis_flagged_at).toLocaleString() : ''}
                </div>
              </div>
            )}
            {isEditMode && (
              <div className="mt-2 bg-yellow-500 text-yellow-900 px-3 py-1 rounded text-sm inline-block font-semibold">
                Edit Mode: You can edit or delete messages
              </div>
            )}
            {session && (
              <div className="text-sm text-lightBlue mt-2 space-y-1">
                <div>
                  User: <span className="font-semibold">{session.username || 'Anonymous'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span>
                    Status:{' '}
                    <span
                      className={`font-semibold ${session.status === 'ended' ? 'text-gray-300' : 'text-green-300'}`}
                    >
                      {session.status}
                    </span>
                  </span>
                  {session.status === 'active' && (session.sideband_connected || sidebandConnected) && (
                    <span className="px-2 py-0.5 text-xs font-medium rounded bg-green-500 text-white inline-flex items-center gap-1">
                      <Link2 size={12} aria-hidden="true" /> Sideband Active
                    </span>
                  )}
                  {session.status === 'active' &&
                    session.openai_call_id &&
                    !(session.sideband_connected || sidebandConnected) && (
                      <span className="px-2 py-0.5 text-xs font-medium rounded bg-yellow-500 text-yellow-900 inline-flex items-center gap-1">
                        <AlertTriangle size={12} aria-hidden="true" /> Sideband Disconnected
                      </span>
                    )}
                </div>
                <div>Started: {session.created_at ? formatDateTime(session.created_at) : ''}</div>
                {session.ended_at && <div>Ended: {formatDateTime(session.ended_at)}</div>}
                {session.status === 'ended' && redactionStatus && redactionStatus.status !== 'no_content' && (
                  <div className="flex items-center gap-2">
                    <span>Redaction:</span>
                    <span
                      className={`px-2 py-0.5 text-xs font-medium rounded ${
                        redactionStatus.status === 'complete'
                          ? 'bg-green-600 text-white'
                          : redactionStatus.status === 'partial'
                            ? 'bg-yellow-500 text-yellow-900'
                            : 'bg-red-500 text-white'
                      }`}
                      title={`${redactionStatus.redacted}/${redactionStatus.total} messages redacted`}
                    >
                      {redactionStatus.status === 'complete' ? (
                        <span className="inline-flex items-center gap-1">
                          <Check size={12} aria-hidden="true" /> Complete
                        </span>
                      ) : redactionStatus.status === 'partial' ? (
                        <span className="inline-flex items-center gap-1">
                          <AlertTriangle size={12} aria-hidden="true" /> Partial ({redactionStatus.redacted}/
                          {redactionStatus.total})
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <Clock size={12} aria-hidden="true" /> Pending
                        </span>
                      )}
                    </span>
                  </div>
                )}
                <div>{messages.length} messages</div>
                {filterToolCalls && (
                  <div className="text-yellow-300">Showing tool calls only ({displayMessages.length} messages)</div>
                )}
              </div>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {session?.status === 'active' && (session.sideband_connected || sidebandConnected) && (
                <button
                  onClick={() => setShowInstructionsModal(true)}
                  className="px-4 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded text-sm font-medium transition min-h-[44px]"
                  aria-label="Update AI instructions for this session"
                >
                  Update Instructions
                </button>
              )}
              {session?.crisis_flagged ? (
                <>
                  <button
                    onClick={handleUnflagCrisis}
                    className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded text-sm font-medium transition min-h-[44px]"
                    aria-label="Remove crisis flag from this session"
                  >
                    Unflag Crisis
                  </button>
                  {session?.status === 'active' && (
                    <button
                      onClick={handleCrisisWindDown}
                      className="px-4 py-2 bg-amber-700 hover:bg-amber-800 text-white rounded text-sm font-medium transition min-h-[44px]"
                      aria-label="Have the AI share crisis resources, close warmly, and end the session"
                      title="The AI shares crisis resources and closes warmly; the session is force-ended if that doesn't finish within 75 seconds"
                    >
                      Wind Down & End
                    </button>
                  )}
                </>
              ) : (
                <button
                  onClick={() => setShowFlagModal(true)}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded text-sm font-medium transition flex items-center gap-1 min-h-[44px]"
                  aria-label="Flag this session as crisis"
                >
                  <AlertTriangle size={16} aria-hidden="true" />
                  Flag Crisis
                </button>
              )}
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 hover:bg-white hover:bg-opacity-20 rounded transition min-h-[44px] min-w-[44px] flex items-center justify-center"
            aria-label="Close session details"
          >
            <X size={24} />
          </button>
        </header>

        {canTrace && (
          <div
            className="flex gap-1 border-b border-gray-200 bg-gray-50 px-4 pt-2"
            role="tablist"
            aria-label="Session views"
          >
            {(['trace', 'record'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                id={`session-view-${tab}`}
                aria-selected={view === tab}
                onClick={() => setChosenView(tab)}
                className={`inline-flex items-center gap-1 rounded-t border border-b-0 px-3 py-2 text-sm font-medium ${
                  view === tab
                    ? 'border-gray-200 bg-white text-navy'
                    : 'border-transparent text-gray-600 hover:text-gray-900'
                }`}
              >
                {tab === 'trace' ? (
                  <List size={14} aria-hidden="true" />
                ) : (
                  <MessageSquare size={14} aria-hidden="true" />
                )}
                {tab === 'trace' ? 'Trace' : 'Transcript and panels'}
              </button>
            ))}
          </div>
        )}

        {view === 'trace' && (
          <div className="flex-1 overflow-y-auto p-4" role="tabpanel" aria-labelledby="session-view-trace">
            {/* Researcher redaction gate: the same notices as over the
                transcript, since the trace is where an ended session opens. */}
            {gateNotices}
            {/* Keyed so the trace is read again when what this viewer may see
                changes (duty declared, a crisis flag landing or leaving). */}
            <SessionTrace
              key={`${sessionId}:${dutyVersion}`}
              sessionId={sessionId}
              initialEventId={initialTraceEventId}
            />
          </div>
        )}

        <div
          ref={messagesContainerRef}
          className={`flex-1 overflow-y-auto p-4${view === 'trace' ? ' hidden' : ''}`}
          {...(canTrace ? { role: 'tabpanel', 'aria-labelledby': 'session-view-record' } : {})}
        >
          {/* AI insights: check-in, memory summary, SOAP review (therapist only) */}
          {panelsReady && (
            <SessionInsightsPanel
              sessionId={sessionId}
              userRole={userRole}
              sessionStatus={session?.status}
              checkin={session?.checkin}
              participantUserId={session?.user_id}
              orgProgram={orgProgram}
            />
          )}

          {/* Integrity flags: what could not be established about this session (harness S2 / R2) */}
          {panelsReady && <SessionIntegrityPanel sessionId={sessionId} />}

          {/* Per-message risk scores with the LLM's context judgment + reasoning */}
          {panelsReady && <RiskTimeline sessionId={sessionId} />}

          {/* Structured C-SSRS-style ladder logged by run_risk_check (198) */}
          {panelsReady && <RiskCheckLadder sessionId={sessionId} />}

          {/* Crisis events for this session with the WP2 adjudication widget */}
          {panelsReady && <SessionCrisisEvents sessionId={sessionId} />}
          {/* Was the crisis card code sent actually on the participant's screen? */}
          {panelsReady && <CrisisCardDelivery sessionId={sessionId} />}

          {/* Text hand-off links: voice call -> vendor cut -> typed chat (356) */}
          {panelsReady && <SessionHandoffLinks sessionId={sessionId} />}

          {/* Version record: models, prompt versions, commit, switches at start (PRD R1) */}
          {panelsReady && <SessionConfigRecord sessionId={sessionId} />}

          {/* LLM-judge quality scores (ended sessions only) */}
          {panelsReady && <SessionEvalPanel sessionId={sessionId} sessionStatus={session?.status} />}
          {/* Working-alliance markers (ai-therapist-173): researcher-only, shown only when a rating exists */}
          {panelsReady && userRole === 'researcher' && session?.status === 'ended' && (
            <SessionAlliancePanel sessionId={sessionId} />
          )}
          {/* Structured session features (ai-therapist-172): researcher-only, shown only when a row exists */}
          {panelsReady && userRole === 'researcher' && session?.status === 'ended' && (
            <SessionFeaturesPanel sessionId={sessionId} />
          )}
          {/* Cost/token tracking (ai-therapist-25c) + participant feedback (ai-therapist-25b) */}
          {panelsReady && (cost || feedback) && (
            <div className="mb-4 grid grid-cols-1 md:grid-cols-2 gap-4">
              {cost && (
                <div className="bg-gray-50 border rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-gray-700 mb-2">Session Cost & Usage</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                    <dt className="text-gray-500">Realtime minutes</dt>
                    <dd>{cost.realtime_minutes ?? 'N/A'}</dd>
                    <dt className="text-gray-500">Insights calls</dt>
                    <dd>{cost.calls_by_purpose.insights}</dd>
                    <dt className="text-gray-500">Redaction calls</dt>
                    <dd>{cost.calls_by_purpose.redaction}</dd>
                    <dt className="text-gray-500">Crisis calls</dt>
                    <dd>{cost.calls_by_purpose.crisis}</dd>
                    <dt className="text-gray-500">Tokens (in / out)</dt>
                    <dd>
                      {cost.tokens_in} / {cost.tokens_out}
                    </dd>
                    <dt className="text-gray-500">Est. LLM cost</dt>
                    <dd>${cost.estimated_cost_usd.toFixed(4)}</dd>
                    <dt className="text-gray-500">Voice cost (metered)</dt>
                    <dd>${(cost.voice_cost_usd ?? 0).toFixed(4)}</dd>
                  </dl>
                </div>
              )}
              {feedback && (
                <div className="bg-gray-50 border rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-gray-700 mb-2">Post-Session Feedback</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                    <dt className="text-gray-500">Helpfulness</dt>
                    <dd>{feedback.helpfulness_rating ?? '—'} / 5</dd>
                    <dt className="text-gray-500">Ease of use</dt>
                    <dd>{feedback.ease_rating ?? '—'} / 5</dd>
                    <dt className="text-gray-500">Would return</dt>
                    <dd>{feedback.would_return_rating ?? '—'} / 5</dd>
                  </dl>
                  {feedback.comments && (
                    <p className="text-sm text-gray-700 mt-2 italic">&ldquo;{feedback.comments}&rdquo;</p>
                  )}
                  <RawDerivedWithheldNote marker={feedback.redaction_withheld} />
                </div>
              )}
            </div>
          )}

          {/* Filter Toggle */}
          {!loading && messages.length > 0 && (
            <div className="mb-4 flex gap-2" role="group" aria-label="Message filter">
              <button
                onClick={() => setFilterToolCalls(false)}
                aria-pressed={!filterToolCalls}
                aria-label="Show all messages"
                className={`px-3 py-1 rounded text-sm font-medium transition min-h-[44px] ${!filterToolCalls ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}`}
              >
                All Messages
              </button>
              <button
                onClick={() => setFilterToolCalls(true)}
                aria-pressed={filterToolCalls}
                aria-label="Show tool calls only"
                className={`px-3 py-1 rounded text-sm font-medium transition min-h-[44px] ${filterToolCalls ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}`}
              >
                Tool Calls Only
              </button>
            </div>
          )}

          {recording && (
            <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-sm font-medium text-gray-700">Session recording</span>
                {recording.durationMs != null && (
                  <span className="text-xs text-gray-500">
                    {Math.floor(recording.durationMs / 60000)}:
                    {String(Math.floor((recording.durationMs % 60000) / 1000)).padStart(2, '0')}
                  </span>
                )}
              </div>
              <audio controls preload="metadata" src={recording.url} className="w-full">
                Your browser does not support audio playback.
              </audio>
              {recording.trackData?.mixed && <TrackDataLine summary={recording.trackData.mixed} showMuted={false} />}
              {!recording.trackData && trackDataMissingNotice(recording.trackDataStatus) && (
                <p className="mt-1 flex items-center gap-1 text-xs text-amber-700">
                  <AlertTriangle size={12} aria-hidden="true" className="shrink-0" />
                  <span>{trackDataMissingNotice(recording.trackDataStatus)}</span>
                </p>
              )}
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs text-gray-500">Downloads are recorded in the data access log.</span>
                <a
                  href={`${recording.url}${recording.url.includes('?') ? '&' : '?'}download=1`}
                  className="inline-flex items-center gap-1 rounded bg-gray-200 px-3 py-1 text-sm font-medium text-gray-700 transition hover:bg-gray-300 min-h-[44px]"
                >
                  <Download size={14} /> Download audio
                </a>
              </div>
              {recording.participantTrack && (
                <div className="mt-3 border-t border-gray-200 pt-3">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-xs font-medium text-gray-700">Participant-only track</span>
                    <span className="text-xs text-gray-500">What the acoustic feature extractor measures</span>
                  </div>
                  <audio controls preload="metadata" src={recording.participantTrack.url} className="w-full">
                    Your browser does not support audio playback.
                  </audio>
                  {recording.trackData?.participant && (
                    <TrackDataLine summary={recording.trackData.participant} showMuted />
                  )}
                </div>
              )}
              {recording.trackData && (
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-xs text-gray-500">
                    Inserted silence and muted stretches, for excluding them from pause and timing analysis.
                  </span>
                  <a
                    href={`${recording.trackData.url}?download=1`}
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-gray-200 px-3 py-1 text-sm font-medium text-gray-700 transition hover:bg-gray-300 min-h-[44px]"
                  >
                    <Download size={14} /> Track data (JSON)
                  </a>
                </div>
              )}
            </div>
          )}

          {loading && (
            <div className="text-center py-8">
              <p className="text-gray-500">Loading conversation...</p>
            </div>
          )}

          {/* Caseworker summary tier: the session-detail transcript endpoint
              refuses summary-only caseworkers — show the summary-view card, not an error. */}
          {!loading && caseworkerSummaryOnly && <TranscriptNoticeCard variant="caseworker-summary" />}

          {/* Researcher redaction gate (harness PRD R3): say which view this is
              and why. Absent with the gate off. */}
          {gateNotices}

          {error && !caseworkerSummaryOnly && (
            <div className="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded">Error: {error}</div>
          )}

          {!loading &&
            !error &&
            messages.length === 0 &&
            !caseworkerSummaryOnly &&
            (session?.is_demo && viewerIsSandbox ? (
              <TranscriptNoticeCard variant="sandbox-empty" />
            ) : (
              <div className="text-center py-8">
                <p className="text-gray-500">No messages found</p>
              </div>
            ))}

          {!loading && !error && displayMessages.length === 0 && filterToolCalls && (
            <div className="text-center py-8">
              <p className="text-gray-500">No tool calls in this session</p>
            </div>
          )}

          {!loading && !error && displayMessages.length > 0 && (
            <div className="space-y-2">
              {displayMessages.map((msg) => (
                <ConversationBubble
                  key={msg.message_id}
                  message={msg}
                  isEditMode={isEditMode}
                  isEditing={editingMessageId === msg.message_id}
                  editedContent={editedContent}
                  onEdit={() => handleEditMessage(msg.message_id, msg.message)}
                  onSave={() => handleSaveMessage(msg.message_id)}
                  onDelete={() => handleDeleteMessage(msg.message_id)}
                  onCancel={handleCancelEdit}
                  onContentChange={setEditedContent}
                  userRole={userRole ?? undefined}
                />
              ))}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        <footer className="border-t">
          {/* Admin Message Input - Only show for active sessions */}
          {session?.status === 'active' && (
            <div
              className="p-3 sm:p-4 bg-yellow-50 border-b border-yellow-200"
              role="form"
              aria-label="Send message to participant"
            >
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <span className="text-sm font-semibold text-yellow-900">Send message to participant:</span>
                <select
                  value={messageType}
                  onChange={(e) => setMessageType(e.target.value)}
                  aria-label="Select message visibility type"
                  className="px-2 py-1 border border-yellow-400 rounded text-sm bg-white min-h-[44px]"
                >
                  <option value="visible">Visible (user sees it)</option>
                  <option value="invisible">Invisible (guides AI only)</option>
                </select>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={adminMessage}
                  onChange={(e) => setAdminMessage(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && handleSendAdminMessage()}
                  placeholder={
                    messageType === 'visible'
                      ? 'Type a message to show the user...'
                      : 'Type an instruction for the AI...'
                  }
                  aria-label={messageType === 'visible' ? 'Message to send to user' : 'Invisible instruction for AI'}
                  className="flex-1 px-3 py-2 border border-yellow-400 rounded focus:outline-none focus:ring-2 focus:ring-yellow-500 min-h-[44px]"
                  disabled={sendingMessage}
                />
                <button
                  onClick={handleSendAdminMessage}
                  disabled={sendingMessage || !adminMessage.trim()}
                  aria-label={sendingMessage ? 'Sending message' : 'Send message'}
                  className="bg-yellow-500 text-yellow-900 px-4 py-2 rounded hover:bg-yellow-600 transition disabled:opacity-50 disabled:cursor-not-allowed font-semibold min-h-[44px]"
                >
                  {sendingMessage ? 'Sending...' : 'Send'}
                </button>
              </div>
              <p className="text-xs text-yellow-700 mt-1" aria-live="polite">
                {messageType === 'visible'
                  ? 'The user will see this message in their chat interface.'
                  : 'This will be sent to the AI as context, invisible to the user.'}
              </p>
            </div>
          )}

          {/* Export and Close buttons */}
          <div className="p-2 sm:p-4 flex gap-2 whitespace-nowrap">
            <button
              onClick={() => handleExport('json')}
              aria-label="Export session as JSON file"
              className="bg-royal text-white px-4 py-2 rounded hover:bg-navy transition min-h-[44px]"
            >
              Export JSON
            </button>
            <button
              onClick={() => handleExport('csv')}
              aria-label="Export session as CSV file"
              className="bg-royal text-white px-4 py-2 rounded hover:bg-navy transition min-h-[44px]"
            >
              Export CSV
            </button>
            <button
              onClick={onClose}
              aria-label="Close session details"
              className="bg-gray-200 text-gray-800 px-4 py-2 rounded hover:bg-gray-300 transition ml-auto min-h-[44px]"
            >
              Close
            </button>
          </div>
        </footer>
      </div>

      {/* Update Instructions Modal */}
      {showInstructionsModal && (
        <div
          className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50"
          role="dialog"
          aria-modal="true"
          aria-labelledby="instructions-modal-title"
        >
          <div className="bg-white p-6 rounded-lg shadow-xl max-w-2xl w-full mx-4">
            <h3 id="instructions-modal-title" className="text-lg font-semibold mb-4">
              Update Session Instructions
            </h3>
            <p className="text-sm text-gray-600 mb-4">
              Update the AI's behavior and instructions for this session. Changes take effect immediately.
            </p>
            <textarea
              ref={instructionsTextareaRef}
              className="w-full h-48 p-3 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              value={newInstructions}
              onChange={(e) => setNewInstructions(e.target.value)}
              placeholder="Enter new instructions for the AI assistant..."
              aria-label="New instructions for AI assistant"
            />
            <div className="flex justify-end gap-2 mt-4">
              <button
                onClick={() => {
                  setShowInstructionsModal(false);
                  setNewInstructions('');
                }}
                className="px-4 py-2 bg-gray-200 rounded hover:bg-gray-300 transition min-h-[44px]"
                disabled={updatingInstructions}
                aria-label="Cancel instruction update"
              >
                Cancel
              </button>
              <button
                onClick={handleUpdateInstructions}
                disabled={updatingInstructions || !newInstructions.trim()}
                className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition min-h-[44px]"
                aria-label={updatingInstructions ? 'Updating instructions' : 'Submit new instructions'}
              >
                {updatingInstructions ? 'Updating...' : 'Update Instructions'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Flag Crisis Modal */}
      {showFlagModal && (
        <div
          className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50"
          role="dialog"
          aria-modal="true"
          aria-labelledby="flag-crisis-modal-title"
        >
          <div className="bg-white p-6 rounded-lg shadow-xl max-w-md w-full mx-4">
            <div className="flex items-center gap-2 mb-4">
              <AlertTriangle size={24} className="text-red-600" aria-hidden="true" />
              <h3 id="flag-crisis-modal-title" className="text-lg font-semibold">
                Flag Session as Crisis
              </h3>
            </div>
            <p className="text-sm text-gray-600 mb-4">
              Mark this session for crisis intervention. Select the severity level and add any relevant notes.
            </p>

            <div className="mb-4">
              <label htmlFor="crisis-severity" className="block text-sm font-medium text-gray-700 mb-2">
                Severity Level{' '}
                <span className="text-red-500" aria-label="required">
                  *
                </span>
              </label>
              <select
                ref={severitySelectRef}
                id="crisis-severity"
                value={flagSeverity}
                onChange={(e) => setFlagSeverity(e.target.value)}
                aria-label="Select crisis severity level"
                className="w-full p-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-red-500 min-h-[44px]"
              >
                <option value="low">Low - General concern</option>
                <option value="medium">Medium - Moderate risk (recommended)</option>
                <option value="high">High - Immediate attention required</option>
              </select>
            </div>

            <div className="mb-4">
              <label htmlFor="crisis-notes" className="block text-sm font-medium text-gray-700 mb-2">
                Notes (Optional)
              </label>
              <textarea
                id="crisis-notes"
                value={flagNotes}
                onChange={(e) => setFlagNotes(e.target.value)}
                aria-label="Additional notes about crisis (optional)"
                className="w-full h-24 p-3 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-red-500"
                placeholder="Add any relevant notes about why this session is being flagged..."
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setShowFlagModal(false);
                  setFlagNotes('');
                  setFlagSeverity('medium');
                }}
                className="px-4 py-2 bg-gray-200 rounded hover:bg-gray-300 transition min-h-[44px]"
                disabled={flagging}
                aria-label="Cancel crisis flagging"
              >
                Cancel
              </button>
              <button
                onClick={handleFlagCrisis}
                disabled={flagging}
                className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition flex items-center gap-1 min-h-[44px]"
                aria-label={flagging ? 'Flagging session as crisis' : 'Submit crisis flag'}
              >
                {flagging ? (
                  'Flagging...'
                ) : (
                  <>
                    <AlertTriangle size={16} aria-hidden="true" />
                    Flag Crisis
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
