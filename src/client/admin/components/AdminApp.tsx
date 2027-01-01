import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  DollarSign,
  BarChart2,
  List,
  Download,
  Users,
  Activity,
  Settings,
  AlertCircle,
  Key,
  AlertTriangle,
  CheckSquare,
  FileText,
  Trash2,
  BookOpen,
  Clipboard,
  FilePlus,
  X,
  EyeOff,
  UserCheck,
  Target,
  Inbox,
  ArrowUpCircle,
  MessageSquare,
  MessageCircle,
  Box,
  Info,
  RefreshCw,
  ExternalLink,
  Eye,
  Mail,
  Search,
  Briefcase,
} from 'react-feather';
import type { ProgramClientConfig } from '../../../shared/programProfiles';
import AdminHeader from './AdminHeader';
import SandboxBanner from './SandboxBanner';
import HealthStrip from './HealthStrip';
import MissingDraftsNotice from './MissingDraftsNotice';
import useAuth from '../hooks/useAuth';
import {
  configureAdminUsageTelemetry,
  installAdminUsageTracking,
  recordAdminUsage,
  setAdminUsageView,
} from '../utils/adminUsageTelemetry';
import { openParticipantDeepLink, participantProfileSummary } from '../utils/deepLink';
import { traceEventFromHash } from '../utils/sessionTrace';
import ToastContainer from '../../shared/components/Toast';
import { getJson } from '../../shared/http';
import DemoSwitcher from '../../shared/components/DemoSwitcher';
import ErrorBoundary from '../../shared/components/ErrorBoundary';
import BugReport from '../../main/components/BugReport';

// Heavy, independently-navigable views are code-split so the initial admin
// bundle stays small.
const SessionList = lazy(() => import('./SessionList'));
const SessionDetail = lazy(() => import('./SessionDetail'));
const Analytics = lazy(() => import('./Analytics'));
const MailView = lazy(() => import('./MailView'));
const ExportPanel = lazy(() => import('./ExportPanel'));
const UserManagement = lazy(() => import('./UserManagement'));
const LiveMonitoring = lazy(() => import('./LiveMonitoring'));
const SystemConfig = lazy(() => import('./SystemConfig'));
const OrgProgramSettings = lazy(() => import('./OrgProgramSettings'));
const CostDashboard = lazy(() => import('./CostDashboard'));
const SystemPrompts = lazy(() => import('./SystemPrompts'));
const RateLimitedUsers = lazy(() => import('./RateLimitedUsers'));
const UserSessions = lazy(() => import('./UserSessions'));
const CrisisManagement = lazy(() => import('./CrisisManagement'));
const MFASetup = lazy(() => import('./MFASetup'));
const DataRetention = lazy(() => import('./DataRetention'));
const KnowledgeBase = lazy(() => import('./KnowledgeBase'));
const ConsentVersions = lazy(() => import('./ConsentVersions'));
const AdverseEvents = lazy(() => import('./AdverseEvents'));
const StudyOps = lazy(() => import('./StudyOps'));
const EvalsView = lazy(() => import('./EvalsView'));
const ParticipantProfile = lazy(() => import('./ParticipantProfile'));
const RedactionReview = lazy(() => import('./RedactionReview'));
const CaseloadView = lazy(() => import('./CaseloadView'));
const CaseworkerDashboard = lazy(() => import('./CaseworkerDashboard'));
const WorkQueue = lazy(() => import('./WorkQueue'));
const NotificationPreferences = lazy(() => import('./NotificationPreferences'));
const EscalationInbox = lazy(() => import('./escalations/EscalationInbox'));
const MessagingInbox = lazy(() => import('./MessagingInbox'));
const SandboxInvites = lazy(() => import('./SandboxInvites'));
const QualtricsSync = lazy(() => import('./QualtricsSync'));
const SurveyData = lazy(() => import('./SurveyData'));
const Assistant = lazy(() => import('./Assistant'));
const DataAccessAudit = lazy(() => import('./DataAccessAudit'));
const SemanticSearch = lazy(() => import('./SemanticSearch'));

// The subset of the users-table row the profile page needs up front.
export interface ProfileUserSummary {
  userid: number;
  username: string;
  role: string;
  preferred_voice?: string | null;
  preferred_language?: string | null;
  mfa_enabled?: boolean;
  memory_enabled?: boolean;
  risk_context_share_enabled?: boolean;
  created_at?: string | null;
}

function ViewLoading() {
  return (
    <div className="flex items-center justify-center h-full p-8 text-gray-500" role="status" aria-live="polite">
      Loading…
    </div>
  );
}

// Role-dependent landing view (caseworker portal): caseworker lands on
// triage, therapist on caseload, everyone else on sessions.
function landingViewFor(role: string | null): string {
  if (role === 'caseworker') return 'triage';
  if (role === 'therapist') return 'caseload';
  return 'sessions';
}

export default function AdminApp() {
  // null until the auth-status fetch resolves — the shell shows ViewLoading
  // so the landing view can depend on the role without a sessions flash.
  const [currentView, setCurrentViewState] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedTraceEventId, setSelectedTraceEventId] = useState<string | null>(null);
  // Participant profile drill-down from the Users table (ai-therapist-110);
  // mirrors the selectedSessionId/SessionDetail pattern.
  const [selectedUser, setSelectedUser] = useState<ProfileUserSummary | null>(null);
  const [isEditMode, setIsEditMode] = useState(false);
  // Shared cached auth status: role for nav/landing, sandbox flag for the
  // persistent banner + one-time onboarding callout (all client data in a
  // sandbox account is synthetic).
  const { role: userRole, username, isSandbox, isCareTeam, loading: authLoading } = useAuth();
  const [sandboxCalloutDismissed, setSandboxCalloutDismissed] = useState(() => {
    try {
      return localStorage.getItem('sandbox-onboarding-dismissed') === '1';
    } catch {
      return false;
    }
  });
  // Deployment posture (migration 060): 'research' shows every study surface;
  // 'clinical' (therapist pilot) hides the research-only nav items. UI framing
  // only — server-side authorization is unchanged.
  const [deploymentMode, setDeploymentMode] = useState<'research' | 'clinical'>('research');
  const [orgProgram, setOrgProgram] = useState<ProgramClientConfig | null>(null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  // Adverse-event deadline reminder: count of overdue + due-soon drafts, shown
  // as a red badge on the Adverse Events nav item (ai-therapist-95).
  const [aeReminderCount, setAeReminderCount] = useState(0);
  // Open-escalations + unread-messages nav badges (care-team roles only).
  const [escalationCount, setEscalationCount] = useState(0);
  const [messagingUnread, setMessagingUnread] = useState(0);

  const setCurrentView = useCallback((view: string) => setCurrentViewState(view), []);

  // De-identified usage telemetry (migration 096): enable from the public
  // features flag, then report views/overlays by NAME only. The module never
  // sends identity; the server stores only the coarse role cohort.
  const currentViewRef = useRef<string | null>(null);
  useEffect(() => {
    currentViewRef.current = currentView;
    setAdminUsageView(currentView);
  }, [currentView]);

  useEffect(() => {
    installAdminUsageTracking();
    getJson<{ telemetry_admin_usage?: boolean }>('/api/config/features')
      .then((data) => {
        configureAdminUsageTelemetry(data?.telemetry_admin_usage === true);
        // Re-report the view that was active before the flag arrived (the
        // module drops events while disabled, including the landing view).
        setAdminUsageView(currentViewRef.current);
      })
      .catch(() => {
        /* stays disabled */
      });
  }, []);

  useEffect(() => {
    if (selectedSessionId !== null) recordAdminUsage('overlay_open', { overlay: 'session_detail' });
  }, [selectedSessionId]);
  useEffect(() => {
    if (selectedUser !== null) recordAdminUsage('overlay_open', { overlay: 'participant_profile' });
  }, [selectedUser]);

  // Once the shared auth-status fetch resolves, pick the role-dependent
  // landing view. useAuth falls back to a null role on any failure, so the
  // shell never wedges on ViewLoading.
  useEffect(() => {
    if (authLoading) return;
    setCurrentViewState((prev) => prev ?? landingViewFor(userRole));
  }, [authLoading, userRole]);

  // Fetch the deployment mode once; anything but an explicit 'clinical' keeps
  // the research default (missing row, demo fixtures, fetch failure).
  useEffect(() => {
    getJson<{ value?: { mode?: string } }>('/admin/api/config/deployment_mode')
      .then((data) => {
        if (data?.value?.mode === 'clinical') setDeploymentMode('clinical');
      })
      .catch(() => {
        /* keep research default */
      });
    getJson<{ program?: ProgramClientConfig }>('/admin/api/organizations/current')
      .then((data) => {
        if (data?.program) setOrgProgram(data.program);
      })
      .catch(() => {
        /* keep default */
      });
  }, []);

  // Session deep link: crisis SMS pages link to /admin#session=<id> so the
  // on-call researcher lands directly on the flagged session instead of the
  // dashboard root. Read once on mount; the hash is cleared so a later reload
  // doesn't resurrect a stale session view.
  useEffect(() => {
    const match = /[#&]session=([^&]+)/.exec(window.location.hash);
    if (match) {
      // #session=<id>&event=<event id> opens the session's trace on one line (harness S1).
      setSelectedTraceEventId(traceEventFromHash(window.location.hash));
      setSelectedSessionId(decodeURIComponent(match[1]));
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  // Fetch AE deadline counts once on mount for the nav badge.
  useEffect(() => {
    getJson<{ counts?: { overdue?: number; due_soon?: number } }>('/admin/api/adverse-events?status=draft')
      .then((data) => {
        if (data?.counts) setAeReminderCount((data.counts.overdue ?? 0) + (data.counts.due_soon ?? 0));
      })
      .catch(() => {
        /* nav badge is best-effort */
      });
  }, []);

  // Open-escalations + unread-messages badges for care-team roles. Refreshed
  // on view changes so acting on items updates the counts without a reload.
  useEffect(() => {
    if (!isCareTeam) return;
    getJson<{ count?: number }>('/admin/api/escalations?count_only=1')
      .then((data) => {
        if (typeof data?.count === 'number') setEscalationCount(data.count);
      })
      .catch(() => {
        /* nav badge is best-effort */
      });
    getJson<{ unread_total?: number }>('/api/admin/messaging/inbox')
      .then((data) => {
        if (typeof data?.unread_total === 'number') setMessagingUnread(data.unread_total);
      })
      .catch(() => {
        /* nav badge is best-effort */
      });
  }, [isCareTeam, currentView]);

  // Open a participant profile from views that only know the client id
  // (triage roster, work queue). Username is resolved best-effort from the
  // caller's caseload; the profile page itself is id-driven.
  const usernameCacheRef = useRef(new Map<number, string>());
  const openParticipantProfile = useCallback(async (clientId: number) => {
    const cache = usernameCacheRef.current;
    if (!cache.has(clientId)) {
      try {
        type CaseloadRow = { userid?: number; client_id?: number; username?: string; client_username?: string };
        const data = await getJson<{ clients?: CaseloadRow[]; assignments?: CaseloadRow[] }>('/admin/api/caseload');
        for (const row of [...(data.clients ?? []), ...(data.assignments ?? [])]) {
          const id = Number(row.userid ?? row.client_id);
          const name = row.username ?? row.client_username;
          if (Number.isInteger(id) && typeof name === 'string') cache.set(id, name);
        }
      } catch {
        /* fall through to the id-only label */
      }
    }
    setSelectedUser(participantProfileSummary(clientId, cache));
  }, []);

  // Participant deep link: a crisis page about a session that was never
  // stored (a chat start that failed; its check-in was still screened) links
  // to /admin#participant=<id> instead of a session that does not exist
  // (ai-therapist-373). Read once on mount and cleared, like #session=.
  useEffect(() => {
    openParticipantDeepLink(
      window.location,
      (participant) => void openParticipantProfile(participant),
      (url) => window.history.replaceState(null, '', url),
    );
  }, [openParticipantProfile]);

  const handleViewSession = (sessionId: string, editMode = false) => {
    setSelectedTraceEventId(null);
    setSelectedSessionId(sessionId);
    setIsEditMode(editMode);
  };

  const handleCloseSession = () => {
    setSelectedSessionId(null);
    setSelectedTraceEventId(null);
    setIsEditMode(false);
  };

  // Grouped navigation (ai-therapist-120). researchOnly marks study-specific
  // surfaces that are hidden when deployment_mode is 'clinical' (therapist
  // pilot framing). demoVisible opens a researcher-gated item to magic-link
  // demo accounts, whose entire admin API is served synthetic fixtures
  // (demo.routes.ts). MFA Security lives in the header account area, not here.
  type NavItem = {
    id: string;
    label: string;
    icon: typeof Activity;
    researcherOnly?: boolean;
    researchOnly?: boolean;
    demoVisible?: boolean;
    roles?: string[];
  };
  const caseworkerFullTranscript =
    orgProgram?.staffModel === 'caseworker_led' && orgProgram?.caseworkerTranscriptAccess === 'full';
  const sessionListRoles = caseworkerFullTranscript
    ? ['therapist', 'caseworker', 'researcher', 'demo']
    : ['therapist', 'researcher', 'demo'];

  const navGroups: Array<{ label: string; items: NavItem[] }> = [
    {
      label: 'Operations',
      items: [
        // Caseworker portal: attention-ranked triage roster + care-team work
        // queue. In clinical_two_tier orgs caseworkers stay summaries-tier;
        // caseworker_led orgs with full transcript access also show Sessions.
        { id: 'triage', label: 'Triage', icon: Target, roles: ['caseworker', 'therapist', 'researcher'] },
        { id: 'work-queue', label: 'Work Queue', icon: Inbox, roles: ['caseworker', 'therapist', 'researcher'] },
        { id: 'live', label: 'Live Monitoring', icon: Activity, roles: ['therapist', 'researcher', 'demo'] },
        { id: 'sessions', label: 'Sessions', icon: List, roles: sessionListRoles },
        // Historic id: 'dashboard' renders the Analytics view.
        { id: 'dashboard', label: 'Analytics', icon: BarChart2, roles: ['therapist', 'researcher', 'demo'] },
        { id: 'assistant', label: 'Assistant', icon: MessageCircle, roles: ['therapist', 'researcher', 'caseworker'] },
      ],
    },
    {
      label: 'Safety',
      items: [
        // Roles mirror the crisis routes (crisis.routes.ts): caseworkers can
        // flag and read the register; wind-down/unflag stay therapist+researcher.
        {
          id: 'crisis',
          label: 'Crisis Management',
          icon: AlertTriangle,
          roles: ['therapist', 'caseworker', 'researcher'],
        },
        {
          id: 'escalations',
          label: 'Escalations',
          icon: ArrowUpCircle,
          roles: ['therapist', 'caseworker', 'researcher'],
        },
        {
          id: 'adverse-events',
          label: 'Adverse Events',
          icon: FilePlus,
          roles: ['therapist', 'caseworker', 'researcher', 'demo'],
        },
      ],
    },
    {
      label: 'People',
      items: [
        { id: 'users', label: 'Users', icon: Users, researcherOnly: true, demoVisible: true },
        // Caseload RBAC (ai-therapist-119): therapist sees own clients +
        // invites; researcher sees the assignment matrix. Hidden from demo
        // accounts for MVP (demoVisible: false).
        {
          id: 'caseload',
          label: 'Caseload',
          icon: UserCheck,
          roles: ['therapist', 'caseworker', 'researcher'],
          demoVisible: false,
        },
        { id: 'messages', label: 'Messages', icon: MessageSquare, roles: ['therapist', 'caseworker', 'researcher'] },
        { id: 'user-sessions', label: 'User Sessions', icon: Key, researcherOnly: true },
        // Staff email from the study domain (ai-therapist-283 phase 2).
        { id: 'mail', label: 'Mail', icon: Mail, researcherOnly: true, demoVisible: false },
        { id: 'rate-limits', label: 'Rate Limits', icon: AlertCircle, roles: ['therapist', 'researcher', 'demo'] },
      ],
    },
    {
      label: 'Research',
      items: [
        { id: 'prompts', label: 'System Prompts', icon: FileText, researcherOnly: true },
        { id: 'knowledge', label: 'Knowledge Base', icon: BookOpen, researcherOnly: true },
        { id: 'evals', label: 'Evals', icon: CheckSquare, researcherOnly: true },
        { id: 'redaction', label: 'Redaction Review', icon: EyeOff, researcherOnly: true },
        // Semantic search over redacted transcripts (ai-therapist-177); the
        // server gate is researcher-only and org-scoped.
        { id: 'transcript-search', label: 'Transcript Search', icon: Search, researcherOnly: true },
        // Audit-trail reads (ai-therapist-197): who has seen participant data.
        { id: 'data-access', label: 'Data Access', icon: Eye, researcherOnly: true },
        { id: 'consent', label: 'Consent Versions', icon: Clipboard, researcherOnly: true },
        { id: 'study-ops', label: 'Study Ops', icon: Clipboard, researcherOnly: true, researchOnly: true },
        { id: 'sandbox', label: 'Sandbox Invites', icon: Box, researcherOnly: true, researchOnly: true },
        { id: 'qualtrics', label: 'Qualtrics Sync', icon: RefreshCw, researcherOnly: true, researchOnly: true },
        { id: 'survey-data', label: 'Survey Data', icon: Clipboard, researcherOnly: true, researchOnly: true },
        // Export stays visible in clinical mode (ai-therapist-199): the server
        // scopes therapists to single assigned-client sessions and refuses
        // bulk/aggregate pulls, and ExportPanel renders the clinician variant.
        { id: 'export', label: 'Export', icon: Download, roles: ['therapist', 'researcher', 'demo'] },
      ],
    },
    {
      label: 'System',
      items: [
        { id: 'organizations', label: 'Organizations & Programs', icon: Briefcase, researcherOnly: true },
        { id: 'costs', label: 'OpenAI Spend', icon: DollarSign, researcherOnly: true },
        { id: 'config', label: 'System Config', icon: Settings, researcherOnly: true },
        { id: 'retention', label: 'Data Retention', icon: Trash2, researcherOnly: true },
      ],
    },
  ];

  const hideResearchOnly = deploymentMode === 'clinical' || (orgProgram !== null && !orgProgram.isResearchOrg);

  // Filter nav items based on user role, org kind, and deployment posture;
  // drop groups left empty for this user.
  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      label: group.label === 'Research' && hideResearchOnly ? 'Program & Tools' : group.label,
      items: group.items.filter((item) => {
        if (item.researchOnly && hideResearchOnly) {
          return false;
        }
        if (item.researcherOnly) {
          return userRole === 'researcher' || (item.demoVisible === true && userRole === 'demo');
        }
        // Explicit role allowlist (caseworker portal): hidden unless the
        // resolved role is listed.
        if (item.roles && (!userRole || !item.roles.includes(userRole))) {
          return false;
        }
        // Non-researcherOnly items may still opt out of demo accounts
        // (e.g. Caseload: demoVisible: false — no synthetic fixtures for MVP).
        if (item.demoVisible === false && userRole === 'demo') {
          return false;
        }
        return true;
      }),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="flex flex-col h-dvh bg-gray-50">
      <AdminHeader
        onMenuClick={() => setIsSidebarOpen(true)}
        onMfaClick={() => setCurrentView('mfa')}
        onNotificationNavigate={() => setCurrentView('work-queue')}
        portalTitle={orgProgram?.branding?.adminPortalTitle}
      />
      {/* Health strip (PRD S3): on every admin page, for every staff role.
          Demo accounts have a fixture-backed admin API and no health reading. */}
      {userRole && userRole !== 'demo' && <HealthStrip />}
      {userRole === 'researcher' && <MissingDraftsNotice />}
      {isSandbox && <SandboxBanner />}
      <DemoSwitcher context="admin" role={userRole} />

      <main className="flex-1 overflow-hidden flex relative">
        {/* Mobile overlay backdrop */}
        {isSidebarOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/40 md:hidden"
            onClick={() => setIsSidebarOpen(false)}
            aria-hidden="true"
          />
        )}

        <aside
          className={`fixed inset-y-0 left-0 z-40 w-64 bg-white border-r shadow-sm transform transition-transform duration-200 ease-in-out md:static md:z-auto md:translate-x-0 ${
            isSidebarOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <div className="flex items-center justify-between p-4 pt-[max(1rem,env(safe-area-inset-top))] md:hidden">
            <span className="font-semibold text-gray-700">Menu</span>
            <button
              onClick={() => setIsSidebarOpen(false)}
              className="p-2 -mr-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-500 hover:text-gray-800"
              aria-label="Close menu"
            >
              <X size={20} />
            </button>
          </div>
          <nav className="p-4 pt-0 md:pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] overflow-y-auto h-full">
            {visibleGroups.map((group) => (
              <div key={group.label} className="mb-4">
                <p className="px-4 pb-1 text-xs font-semibold uppercase tracking-wider text-gray-400">{group.label}</p>
                <div className="space-y-1">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        onClick={() => {
                          setCurrentView(item.id);
                          setIsSidebarOpen(false);
                        }}
                        className={`w-full flex items-center gap-3 px-4 py-2.5 min-h-[44px] rounded-lg transition ${
                          currentView === item.id ? 'bg-royal text-white' : 'text-gray-700 hover:bg-gray-100'
                        }`}
                      >
                        <Icon size={20} />
                        <span className="font-medium">{item.label}</span>
                        {item.id === 'adverse-events' && aeReminderCount > 0 && (
                          <span className="ml-auto bg-red-600 text-white rounded-full px-2 py-0.5 text-xs font-bold">
                            {aeReminderCount}
                          </span>
                        )}
                        {item.id === 'escalations' && escalationCount > 0 && (
                          <span className="ml-auto bg-red-600 text-white rounded-full px-2 py-0.5 text-xs font-bold">
                            {escalationCount}
                          </span>
                        )}
                        {item.id === 'messages' && messagingUnread > 0 && (
                          <span className="ml-auto bg-royal text-white rounded-full px-2 py-0.5 text-xs font-bold">
                            {messagingUnread}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}

            {/* Cross-surface jump (Kimberly's request): the participant app in
                a new tab, so stress-testers can flip between the AI side and
                the admin side without hunting for the URL. */}
            <div className="pt-2 mt-2 border-t border-gray-200">
              <a
                href="/"
                target="_blank"
                rel="noopener"
                className="w-full flex items-center gap-3 px-4 py-2.5 min-h-[44px] rounded-lg transition text-gray-700 hover:bg-gray-100"
              >
                <ExternalLink size={20} />
                <span className="font-medium">Participant App</span>
              </a>
            </div>
          </nav>
        </aside>

        <div className="flex-1 overflow-auto">
          {isSandbox && !sandboxCalloutDismissed && (
            <div className="mx-4 mt-4 bg-sky-50 border border-sky-200 rounded-lg p-4 flex gap-3 items-start">
              <Info size={18} className="text-sky-600 shrink-0 mt-0.5" />
              <div className="text-sm text-sky-900 flex-1">
                <p className="font-semibold">Welcome to your sandbox</p>
                <p className="mt-1">
                  A synthetic caseload has been assembled for you: browse the triage roster, work the queue, review
                  notes and escalations, and try messaging. Everything here is fake data — nothing you do reaches real
                  participants or the on-call pager.
                </p>
              </div>
              <button
                onClick={() => {
                  setSandboxCalloutDismissed(true);
                  try {
                    localStorage.setItem('sandbox-onboarding-dismissed', '1');
                  } catch {
                    /* best-effort */
                  }
                }}
                className="p-1 text-sky-500 hover:text-sky-800"
                aria-label="Dismiss sandbox welcome"
              >
                <X size={16} />
              </button>
            </div>
          )}
          <ErrorBoundary resetKey={currentView ?? 'loading'}>
            <Suspense fallback={<ViewLoading />}>
              {currentView === null && <ViewLoading />}
              {currentView === 'triage' && (
                <div className="p-4 md:p-6">
                  <CaseworkerDashboard onSelectClient={openParticipantProfile} />
                </div>
              )}
              {currentView === 'work-queue' && (
                <div className="p-4 md:p-6">
                  <WorkQueue
                    role={userRole === 'caseworker' ? 'caseworker' : 'therapist'}
                    onSelectClient={openParticipantProfile}
                  />
                  <div className="pt-6">
                    <NotificationPreferences />
                  </div>
                </div>
              )}
              {currentView === 'escalations' && <EscalationInbox userRole={userRole} />}
              {currentView === 'messages' && <MessagingInbox />}
              {currentView === 'sandbox' && <SandboxInvites />}
              {currentView === 'dashboard' && <Analytics />}
              {currentView === 'sessions' && <SessionList onViewSession={handleViewSession} />}
              {currentView === 'live' && <LiveMonitoring onViewSession={handleViewSession} />}
              {currentView === 'crisis' && <CrisisManagement onOpenMessages={() => setCurrentView('messages')} />}
              {currentView === 'adverse-events' && <AdverseEvents role={userRole} />}
              {currentView === 'rate-limits' && <RateLimitedUsers />}
              {currentView === 'mfa' && <MFASetup />}
              {currentView === 'users' && <UserManagement onViewUser={setSelectedUser} />}
              {currentView === 'mail' && <MailView />}
              {currentView === 'user-sessions' && <UserSessions />}
              {currentView === 'caseload' && <CaseloadView userRole={userRole} />}
              {currentView === 'prompts' && <SystemPrompts />}
              {currentView === 'knowledge' && <KnowledgeBase />}
              {currentView === 'consent' && <ConsentVersions />}
              {currentView === 'study-ops' && <StudyOps />}
              {currentView === 'qualtrics' && <QualtricsSync />}
              {currentView === 'survey-data' && <SurveyData />}
              {currentView === 'assistant' && <Assistant role={userRole} />}
              {currentView === 'evals' && <EvalsView onViewSession={handleViewSession} />}
              {currentView === 'redaction' && <RedactionReview />}
              {currentView === 'transcript-search' && <SemanticSearch onViewSession={handleViewSession} />}
              {currentView === 'data-access' && <DataAccessAudit onViewSession={handleViewSession} />}
              {currentView === 'retention' && <DataRetention />}
              {currentView === 'costs' && <CostDashboard />}
              {currentView === 'organizations' && <OrgProgramSettings />}
              {currentView === 'config' && <SystemConfig />}
              {currentView === 'export' && <ExportPanel />}
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>

      {selectedUser && (
        <Suspense fallback={null}>
          <ParticipantProfile
            user={selectedUser}
            userRole={userRole}
            orgProgram={orgProgram}
            onClose={() => setSelectedUser(null)}
            onViewSession={(sessionId) => handleViewSession(sessionId)}
            onNavigate={(view) => {
              setSelectedUser(null);
              setCurrentView(view);
            }}
          />
        </Suspense>
      )}

      {selectedSessionId && (
        <Suspense fallback={null}>
          <SessionDetail
            sessionId={selectedSessionId}
            onClose={handleCloseSession}
            isEditMode={isEditMode}
            initialTraceEventId={selectedTraceEventId}
            orgProgram={orgProgram}
          />
        </Suspense>
      )}

      {/* Staff feedback pill (same widget + ingest as the participant side):
          the app is a flightdeck SOURCE — stress-test feedback drops straight
          into Nathan's queue, stamped with the reporter's identity. */}
      {userRole && (
        <BugReport
          buttonLabel="Report feedback"
          heading={
            orgProgram && !orgProgram.isResearchOrg ? 'Feedback for the support team?' : 'Feedback for the study team?'
          }
          subheading="Bugs, rough edges, ideas — anything you notice lands directly in the work queue."
          extraMeta={{ surface: 'admin', reporter: username, reporter_role: userRole }}
        />
      )}

      {/* Toast Notifications */}
      <ToastContainer />
    </div>
  );
}
