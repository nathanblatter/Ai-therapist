// Adverse-event draft assembler (ai-therapist-95). Turns a qualifying crisis
// into a self-contained IRB adverse-event draft: it snapshots the timeline
// (crisis events + risk-check ladder bands + intervention actions) and a
// REDACTED transcript excerpt into the row, so later content wipes or session
// deletion never hollow out the filed report. Raw message content NEVER enters
// an AE row — only content_redacted or redactPHIBatch output.
import {
  getLatestCrisisEventId,
  getRiskCheckSteps,
  getSessionInterventionActions,
  getSessionAeSnapshot,
  getAeExcerptMessages,
  insertAdverseEventDraft,
  isSandboxAccountSession,
  type AdverseEventTimelineEntry,
  type AdverseEventActionEntry,
} from '../db/index.js';
import { getSessionCrisisEvents, HARM_TO_OTHERS_FACTOR, THIRD_PARTY_FACTOR } from './crisisDetection.service.js';
import { redactPHIBatch } from './redaction.service.js';
import { enqueueWorkItem } from './workQueue.service.js';
import { createLogger } from '../utils/logger.js';
import { REDACTION_HOLD_LABELS } from '../../shared/researcherRedactionGate.js';

const log = createLogger('adverseEvent');

function toIso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' || typeof v === 'number') return new Date(v).toISOString();
  return null;
}

/** Build the REDACTED transcript excerpt from the last N messages (up to the
 *  flag, for a late draft). Uses content_redacted when present; redacts the
 *  rest via redactPHIBatch. Raw content is never returned, and a message the
 *  leak check flagged (or could not check) and nobody reviewed is left out,
 *  with the reason in its place. A later review does not change a report that
 *  is already filed. */
async function buildRedactedExcerpt(
  sessionId: string,
  upTo?: { at: Date; messageId: number | null },
): Promise<string | null> {
  const messages = await (upTo ? getAeExcerptMessages(sessionId, 10, upTo) : getAeExcerptMessages(sessionId, 10));
  if (messages.length === 0) return null;

  // Redact any messages that lack a stored redacted form.
  const needRedaction = messages
    .map((m, idx) => ({ idx, content: m.content ?? null, hasRedacted: !!m.content_redacted, hold: m.hold }))
    .filter((m) => !m.hold && !m.hasRedacted && m.content);
  let redactedById = new Map<number, string>();
  if (needRedaction.length > 0) {
    redactedById = await redactPHIBatch(needRedaction.map((m) => ({ id: m.idx, content: m.content })));
  }

  const lines = messages.map((m, idx) => {
    const who = m.role === 'user' ? 'Participant' : m.role === 'assistant' ? 'Assistant' : m.role;
    const text = m.hold
      ? `[${REDACTION_HOLD_LABELS[m.hold]}]`
      : (m.content_redacted ?? redactedById.get(idx) ?? '[redacted]');
    return `${who}: ${text}`;
  });
  return lines.join('\n');
}

interface DraftOptions {
  triggerSource?: 'auto_crisis_flag' | 'manual';
  createdBy?: string;
  /** Who the high flag that triggered an auto-draft was about, when it was not
   *  the participant's own risk. The draft is still written (a reviewer
   *  decides whether it is a reportable event for this participant); its
   *  summary says so, so it is not read as the participant's own crisis. */
  subject?: 'third_party' | 'harm_to_others' | null;
  /** The high flag this draft is for: its time, score and severity come from
   *  that event, because the session row may have moved on. Without it the draft
   *  names the session's latest event, whatever that is. */
  crisisEventId?: number;
  /** The draft is made after the fact (adverseEventDraftSweep), for the flag
   *  `crisisEventId`: the subject comes from that event too, and the excerpt
   *  ends at it. */
  late?: {
    /** Give the excerpt this long. */
    excerptTimeoutMs: number;
    /** File without an excerpt when it cannot be built. */
    allowMissingExcerpt: boolean;
  };
}

/** The fields of a crisis_events row the assembler reads (bigint ids arrive as text). */
interface FlagEvent {
  id: number;
  at: Date;
  score: number | null;
  messageId: number | null;
  subject: 'third_party' | 'harm_to_others' | null;
}

/** The row as a high flag that is owed a draft, or null when it is not one
 *  (the same rule as adverseEvents.queries draftableFlagSql). */
function asHighFlag(raw: Record<string, unknown>): FlagEvent | null {
  const id = Number(raw.event_id);
  const factors = Array.isArray(raw.risk_factors) ? raw.risk_factors : [];
  if (raw.event_id == null || !Number.isFinite(id)) return null;
  if (raw.event_type !== 'flagged' || raw.severity !== 'high' || factors.includes('recovery_continuation')) return null;
  return {
    id,
    at: new Date(raw.created_at as string | Date),
    score: raw.risk_score == null ? null : Number(raw.risk_score),
    messageId: raw.message_id == null ? null : Number(raw.message_id),
    subject: factors.includes(THIRD_PARTY_FACTOR)
      ? 'third_party'
      : factors.includes(HARM_TO_OTHERS_FACTOR)
        ? 'harm_to_others'
        : null,
  };
}

/** The excerpt of a late draft: bounded in time, and only up to the flag. */
async function lateExcerpt(
  sessionId: string,
  flag: FlagEvent,
  late: NonNullable<DraftOptions['late']>,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      buildRedactedExcerpt(sessionId, flag),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('excerpt not ready in time')), late.excerptTimeoutMs);
      }),
    ]);
  } catch (err) {
    if (!late.allowMissingExcerpt) throw err;
    log.error({ err, sessionId }, 'AE draft: the redacted excerpt could not be built; filing without it');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** First sentence of an auto-draft's summary when the flag was about someone else. */
export const AE_SUBJECT_NOTE: Record<'third_party' | 'harm_to_others', string> = {
  third_party:
    'SUBJECT: THIRD PARTY AT RISK. The high flag was raised because the participant reported someone ELSE in ' +
    "crisis; it was not about the participant's own risk. Decide whether this is a reportable event for this " +
    'participant.',
  harm_to_others:
    'SUBJECT: RISK TO OTHERS. The high flag was raised because the participant described thoughts of harming ' +
    'another person; it was not a suicide or self-harm flag. Decide whether this is a reportable event and ' +
    'whether the protocol requires anything further.',
};

/**
 * Auto-draft (or manually draft) an AE report from a session's latest crisis.
 * Idempotent per crisis_event_id (partial unique index + ON CONFLICT DO
 * NOTHING) for the auto path. Manual drafts use crisis_event_id=null so they
 * never collide. Fire-and-forget from the crisis pipeline — MUST NEVER throw.
 * Returns the new report_id, or null (already drafted, no session, or error).
 */
export async function draftAdverseEventFromCrisis(sessionId: string, opts: DraftOptions = {}): Promise<number | null> {
  const triggerSource = opts.triggerSource ?? 'auto_crisis_flag';
  const createdBy = opts.createdBy ?? 'system';
  try {
    const snapshot = await getSessionAeSnapshot(sessionId);
    if (!snapshot) {
      log.warn({ sessionId }, 'AE draft skipped: session not found');
      return null;
    }
    // Non-study sessions (demo accounts, eval-harness runs) are not IRB
    // adverse events — auto-drafting from them would pollute the report queue.
    // Manual drafts stay allowed for demo-role/harness sessions, but NOT for
    // sandbox-owned sessions (which also ride is_demo=TRUE): sandbox clients
    // are synthetic, so a manually filed AE from one is never a real IRB
    // report — only queue noise.
    if (snapshot.is_demo && triggerSource !== 'manual') {
      log.info({ sessionId }, 'AE draft skipped: non-study (demo/harness) session');
      return null;
    }
    if (triggerSource === 'manual' && (await isSandboxAccountSession(sessionId))) {
      log.info({ sessionId }, 'AE draft skipped: sandbox-owned session (manual drafts excluded)');
      return null;
    }
    // Non-research orgs (e.g., service/welfare agencies, therapist practices) do
    // not auto-draft IRB Adverse Event reports — they rely on crisis_events,
    // escalations, and work_items without IRB 7-day submission deadlines.
    if (triggerSource !== 'manual' && snapshot.user_id != null) {
      try {
        const { getOrgConfigForUser } = await import('../utils/orgConfig.js');
        const orgCfg = await getOrgConfigForUser(snapshot.user_id);
        if (orgCfg && !orgCfg.isResearchOrg) {
          log.info(
            { sessionId, orgId: orgCfg.orgId, orgKind: orgCfg.orgKind },
            'AE draft skipped: non-research organization',
          );
          return null;
        }
      } catch {
        /* fail open to drafting so a lookup error never swallows an IRB AE */
      }
    }

    // Manual drafts are not tied to a specific crisis event (avoids colliding
    // with the auto per-event unique index).
    const crisisEventId =
      triggerSource === 'manual' ? null : (opts.crisisEventId ?? (await getLatestCrisisEventId(sessionId)));

    const [crisisEvents, riskSteps, actions] = await Promise.all([
      getSessionCrisisEvents(sessionId),
      getRiskCheckSteps(sessionId),
      getSessionInterventionActions(sessionId),
    ]);

    // The facts of the flag's own event. A first attempt that cannot find it
    // files with the session row's, rather than not at all.
    const flag =
      opts.crisisEventId !== undefined
        ? ((crisisEvents as Array<Record<string, unknown>>)
            .map(asHighFlag)
            .find((e) => e !== null && e.id === Number(crisisEventId)) ?? null)
        : null;
    if (opts.late && !flag) {
      log.warn({ sessionId, crisisEventId }, 'AE draft skipped: not a high flag of this session');
      return null;
    }
    const subject = opts.late && flag ? flag.subject : opts.subject;

    // Timeline: crisis events + risk-check ladder bands (NOT raw answers) +
    // intervention actions, sorted chronologically.
    const timeline: AdverseEventTimelineEntry[] = [];
    for (const raw of crisisEvents as Array<Record<string, unknown>>) {
      timeline.push({
        at: toIso(raw.created_at),
        kind: 'crisis_event',
        detail: `${String(raw.event_type ?? 'event')}${raw.severity ? ` (${raw.severity})` : ''}${raw.risk_score != null ? ` — risk ${raw.risk_score}` : ''}`,
      });
    }
    for (const step of riskSteps) {
      timeline.push({
        at: toIso(step.created_at),
        kind: 'risk_check',
        detail: `${step.step}: ${step.risk_band}`,
      });
    }
    for (const a of actions) {
      timeline.push({ at: toIso(a.performed_at), kind: 'intervention', detail: a.action_type });
    }
    timeline.sort((x, y) => (x.at ?? '').localeCompare(y.at ?? ''));

    const actionsTaken: AdverseEventActionEntry[] = actions.map((a) => ({
      at: toIso(a.performed_at),
      action: a.action_type,
      by: a.performed_by,
    }));

    const transcriptExcerpt =
      opts.late && flag ? await lateExcerpt(sessionId, flag, opts.late) : await buildRedactedExcerpt(sessionId);

    const occurredAt = flag ? flag.at : snapshot.crisis_flagged_at ? new Date(snapshot.crisis_flagged_at) : new Date();
    const riskScore = flag ? flag.score : snapshot.crisis_risk_score;
    const dueAt = new Date(occurredAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    const severity =
      !flag && (['low', 'medium', 'high'] as const).includes(snapshot.crisis_severity as 'high')
        ? (snapshot.crisis_severity as 'low' | 'medium' | 'high')
        : 'high';
    const participantRef = snapshot.user_id != null ? `user ${snapshot.user_id}` : 'anonymous';
    const summary =
      triggerSource === 'manual'
        ? `Manually filed adverse-event report at ${new Date().toISOString()}. Review and complete.`
        : (subject ? `${AE_SUBJECT_NOTE[subject]} ` : '') +
          `Auto-drafted from high-severity crisis flag at ${occurredAt.toISOString()}, risk score ${riskScore ?? 'n/a'}. Review and complete.`;

    const reportId = await insertAdverseEventDraft({
      sessionId,
      crisisEventId,
      userId: snapshot.user_id,
      sessionRef: sessionId,
      participantRef,
      occurredAt,
      severity,
      triggerSource,
      summary,
      timeline,
      transcriptExcerpt,
      actionsTaken,
      dueAt,
      createdBy,
    });

    if (reportId == null) {
      log.info({ sessionId, crisisEventId }, 'AE draft already exists for this crisis event (idempotent no-op)');
    } else {
      log.info({ sessionId, reportId, triggerSource }, 'AE draft created');
      // Work-queue hook (caseworker portal): pool item so the care team sees
      // the draft awaiting review. enqueueWorkItem never throws; sandbox
      // drafts (if any slip past the is_demo guard) are stamped is_sandbox
      // and never email.
      void enqueueWorkItem({
        itemType: 'adverse_event',
        severity: 'warning',
        title: `Adverse event draft #${reportId} awaiting review`,
        detail: { report_id: reportId, trigger_source: triggerSource },
        sourceTable: 'adverse_event_reports',
        sourceId: String(reportId),
        sessionId,
      });
    }
    return reportId;
  } catch (err) {
    // Fire-and-forget contract: swallow so the crisis pipeline is never affected.
    log.error({ err, sessionId }, 'AE draft assembly failed (non-fatal)');
    return null;
  }
}

/**
 * Auto-draft an AE report from a confirmed age-eligibility violation
 * (ai-therapist-106). Same snapshot machinery as the crisis assembler
 * (timeline from intervention actions, redacted excerpt) but categorized as an
 * eligibility_violation with trigger_source='auto_eligibility'. Idempotent per
 * session via the partial unique index (ON CONFLICT DO NOTHING). Fire-and-forget
 * — MUST NEVER throw. Returns the new report_id, or null (already drafted / no
 * session / error).
 */
export async function draftAdverseEventFromEligibility(
  sessionId: string,
  opts: { statedAge: number | null; messageId?: string | number | null } = { statedAge: null },
): Promise<number | null> {
  try {
    const snapshot = await getSessionAeSnapshot(sessionId);
    if (!snapshot) {
      log.warn({ sessionId }, 'Eligibility AE draft skipped: session not found');
      return null;
    }
    // Same non-study guard as the crisis assembler: demo/harness/sandbox
    // sessions (all is_demo=TRUE) are not IRB adverse events (spec s7 #4).
    if (snapshot.is_demo) {
      log.info({ sessionId }, 'Eligibility AE draft skipped: non-study (demo/harness/sandbox) session');
      return null;
    }
    if (snapshot.user_id != null) {
      try {
        const { getOrgConfigForUser } = await import('../utils/orgConfig.js');
        const orgCfg = await getOrgConfigForUser(snapshot.user_id);
        if (orgCfg && !orgCfg.isResearchOrg) {
          log.info(
            { sessionId, orgId: orgCfg.orgId, orgKind: orgCfg.orgKind },
            'Eligibility AE draft skipped: non-research organization',
          );
          return null;
        }
      } catch {
        /* fail open to drafting */
      }
    }

    const actions = await getSessionInterventionActions(sessionId);

    const timeline: AdverseEventTimelineEntry[] = actions.map((a) => ({
      at: toIso(a.performed_at),
      kind: 'intervention',
      detail: a.action_type,
    }));
    timeline.sort((x, y) => (x.at ?? '').localeCompare(y.at ?? ''));

    const actionsTaken: AdverseEventActionEntry[] = actions.map((a) => ({
      at: toIso(a.performed_at),
      action: a.action_type,
      by: a.performed_by,
    }));

    const transcriptExcerpt = await buildRedactedExcerpt(sessionId);

    const occurredAt = new Date();
    const dueAt = new Date(occurredAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    const participantRef = snapshot.user_id != null ? `user ${snapshot.user_id}` : 'anonymous';
    const summary =
      `Auto-drafted: participant disclosed being a minor (stated age ${opts.statedAge ?? 'unknown'}) ` +
      `at ${occurredAt.toISOString()}. Session ended per protocol. Review and complete.`;

    const reportId = await insertAdverseEventDraft({
      sessionId,
      crisisEventId: null,
      userId: snapshot.user_id,
      sessionRef: sessionId,
      participantRef,
      occurredAt,
      severity: 'medium',
      triggerSource: 'auto_eligibility',
      category: 'eligibility_violation',
      summary,
      timeline,
      transcriptExcerpt,
      actionsTaken,
      dueAt,
      createdBy: 'system',
    });

    if (reportId == null) {
      log.info({ sessionId }, 'Eligibility AE draft already exists for this session (idempotent no-op)');
    } else {
      log.info({ sessionId, reportId }, 'Eligibility AE draft created');
      // Work-queue hook (caseworker portal): mirror of the crisis-draft hook.
      void enqueueWorkItem({
        itemType: 'adverse_event',
        severity: 'warning',
        title: `Adverse event draft #${reportId} awaiting review`,
        detail: { report_id: reportId, trigger_source: 'auto_eligibility' },
        sourceTable: 'adverse_event_reports',
        sourceId: String(reportId),
        sessionId,
      });
    }
    return reportId;
  } catch (err) {
    log.error({ err, sessionId }, 'Eligibility AE draft assembly failed (non-fatal)');
    return null;
  }
}
