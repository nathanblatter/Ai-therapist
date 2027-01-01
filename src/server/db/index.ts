// The single import surface for all data access: `import { ... } from '../db'`.
//
// Every query lives in a domain module alongside this barrel. Import from here
// (or directly from a specific module) — there is no data access elsewhere.
export * from './sessions.queries.js';
export * from './messages.queries.js';
export * from './metadataProjection.js';
export * from './stats.queries.js';
export * from './config.queries.js';
export * from './analytics.queries.js';
export * from './export.queries.js';
export * from './rateLimits.queries.js';
export * from './adminSessions.queries.js';
export {
  getSessionIntegrityFlags,
  getSessionIntegrityEvents,
  IntegrityFilterUnavailableError,
  type IntegrityEventRow,
} from './sessionIntegrity.queries.js';
export * from './sideband.queries.js';
export * from './users.queries.js';
export * from './studyStatus.queries.js';
export * from './health.queries.js';
export * from './contentRetention.queries.js';
export * from './userSessions.queries.js';
export * from './accountAudit.queries.js';
export * from './crisis.queries.js';
export * from './redaction.queries.js';
// Ended sessions still without a redacted transcript (ai-therapist-485).
export * from './redactionBacklog.queries.js';
export * from './redactionGate.queries.js';
export * from './accessLog.queries.js';
// Clinician chart bundle reads (ai-therapist-199 item 3).
export * from './clientChart.queries.js';
export * from './assistantAudit.queries.js';
export * from './insights.queries.js';
export * from './tools.queries.js';
export * from './knowledge.queries.js';
// Researcher semantic search over redacted transcripts (ai-therapist-177).
export * from './semanticSearch.queries.js';
export * from './evals.queries.js';
export * from './humanRatings.queries.js';
export * from './ratingQueue.queries.js';
export * from './crisisAdjudications.queries.js';
export * from './pairwiseEvals.queries.js';
export * from './driftAlerts.queries.js';
export * from './caseProfile.queries.js';
// Forget requests and the safety-continuity read (ai-therapist-341, 344).
export * from './memorySuppressions.queries.js';
export * from './returningContext.queries.js';
export * from './consent.queries.js';
export * from './adverseEvents.queries.js';
export * from './worksheets.queries.js';
export * from './riskCheck.queries.js';
export * from './feedback.queries.js';
export * from './costTracking.queries.js';
export * from './liveUsage.queries.js';
export * from './counterfactual.queries.js';
export * from './datasetExport.queries.js';
export * from './dataRetention.queries.js';
export * from './studyOps.queries.js';
export * from './irbPacket.queries.js';
export * from './weeklyDigest.queries.js';
export * from './riskCalibration.queries.js';
export * from './rerank.queries.js';
export * from './participantProfile.queries.js';
export * from './progress.queries.js';
export * from './reflections.queries.js';
export * from './clientEvents.queries.js';
export * from './engagementEvents.queries.js';
export * from './acousticFeatures.queries.js';
export * from './adminUsage.queries.js';
export * from './costAttribution.queries.js';
export * from './funnel.queries.js';
export * from './latency.queries.js';
export * from './practiceAssignments.queries.js';
export * from './harnessRuns.queries.js';
export * from './configEvaluations.queries.js';
export * from './caseload.queries.js';
export * from './invites.queries.js';
// Caseworker portal foundation modules (docs/caseworker-portal.md, slice F).
export * from './organizations.queries.js';
export * from './orgConfig.queries.js';
export * from './staffScope.js';
export * from './careNotes.queries.js';
export * from './escalations.queries.js';
export * from './workQueue.queries.js';
export * from './notifications.queries.js';
export * from './messaging.queries.js';
export * from './messagingRetention.queries.js';
export * from './sandboxInvites.queries.js';
export * from './caseworkerDashboard.queries.js';
export * from './qualtricsSignups.queries.js';
export * from './qualtricsResponses.queries.js';
// Staff email from the admin app (ai-therapist-283 phase 2).
export * from './mail.queries.js';
// Linguistic working-alliance ratings (ai-therapist-173, migration 134).
export * from './allianceRatings.queries.js';
// Structured per-session features (ai-therapist-172, migration 135).
export * from './sessionFeatures.queries.js';
// How sessions ended and opening contract acknowledgements (harness PRD P1/P3,
// migration 144). Their services import the modules directly (see the files).
export * from './sessionEndings.queries.js';
export {
  insertOpeningContractAck,
  getOpeningContractAck,
  type OpeningContractAckRow,
} from './openingContract.queries.js';
// Recent on-call page deliveries for the admin health strip (PRD S3).
export * from './pagingHealth.queries.js';
