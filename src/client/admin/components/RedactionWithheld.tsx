// Researcher redaction gate (harness PRD R3): what staff read in place of text
// the gate withholds. Nothing is dropped silently: a withheld message says why
// (its hold reason), and a record whose raw-derived fields were not sent says
// which fields exist. Wording comes from shared/researcherRedactionGate.ts.
import { Lock } from 'react-feather';
import {
  RAW_DERIVED_WITHHELD_LABEL,
  REDACTION_HOLD_LABELS,
  isRedactionHoldReason,
  type RedactionWithheldMarker,
  type ResearcherGateInfo,
} from '../../../shared/researcherRedactionGate';
import MonitoringDutyToggle from './MonitoringDutyToggle';

/** The line shown in place of a message whose text is withheld. */
export function redactionHoldLabel(reason: unknown): string | null {
  if (reason === null || reason === undefined || reason === '') return null;
  return isRedactionHoldReason(reason) ? REDACTION_HOLD_LABELS[reason] : 'Pending verification';
}

/** In place of a message's text. */
export function RedactionHoldNote({ reason }: { reason: unknown }) {
  const label = redactionHoldLabel(reason);
  if (!label) return null;
  return (
    <div className="text-gray-500 italic flex items-center gap-1.5" data-testid="redaction-hold">
      <Lock size={13} aria-hidden="true" className="shrink-0" />
      <span>{label}</span>
    </div>
  );
}

/** Under a record (crisis event, risk score, judge result, ladder step,
 *  feedback) whose free text was not sent. Renders nothing without a marker. */
export function RawDerivedWithheldNote({ marker }: { marker?: RedactionWithheldMarker | null }) {
  if (!marker || !Array.isArray(marker.fields) || marker.fields.length === 0) return null;
  return (
    <p className="text-xs text-gray-500 italic mt-1 flex items-start gap-1.5" data-testid="redaction-withheld">
      <Lock size={12} aria-hidden="true" className="shrink-0 mt-0.5" />
      <span>
        {RAW_DERIVED_WITHHELD_LABEL} ({marker.fields.join(', ')}).
      </span>
    </p>
  );
}

/** The banner over a transcript: which view this is and on what basis. */
export function redactionGateBannerText(gate: ResearcherGateInfo): string {
  if (gate.basis === 'crisis_response') {
    return 'Shown for crisis response: this session carries a crisis flag, so its content is not held back for verification. Remove the flag when the response is complete.';
  }
  if (gate.basis === 'recent_high_risk') {
    return 'Shown for crisis response: a high-risk reading was recorded for this live session in the last few minutes, so its content is not held back for verification. Your access is recorded.';
  }
  if (gate.basis === 'state_unknown') {
    return 'Shown unredacted because this session is live and its crisis state could not be read just now. Your access is recorded on that basis.';
  }
  if (gate.basis === 'on_duty') {
    return 'You are on safety-monitoring duty: this live session shows unredacted content. Your access is recorded.';
  }
  if (gate.live_requires_duty) {
    return 'This session is live. Unredacted live content is shown only to researchers on safety-monitoring duty: declare duty to monitor it. Until then messages appear only once redacted and verified.';
  }
  if (gate.withheld_messages > 0) {
    return `${gate.withheld_messages} message${gate.withheld_messages === 1 ? ' is' : 's are'} pending verification and not shown: text reaches this view only after redaction succeeded and was checked. Each one says why.`;
  }
  return 'Every message shown here was redacted and verified.';
}

/**
 * The server refused this viewer the session's live room (session:join-denied):
 * nothing new will arrive on this page. Says so, says why, and carries the
 * control that changes it. Declaring duty re-reads the session and joins again
 * (SessionDetail listens for the duty change).
 */
export function LiveJoinDeniedNotice() {
  return (
    <div
      className="mb-4 flex flex-wrap items-center gap-3 bg-amber-50 border border-amber-300 text-amber-900 px-4 py-3 rounded text-sm"
      role="status"
      data-testid="live-join-denied"
    >
      <Lock size={16} aria-hidden="true" className="shrink-0" />
      <span className="flex-1 min-w-[14rem]">
        Live updates are off for this session. It is live, and the live stream is unredacted: it is sent only to
        researchers on safety-monitoring duty, or when the session is flagged for crisis response. Declare duty to
        monitor it; this page then reloads and follows the session.
      </span>
      <MonitoringDutyToggle />
    </div>
  );
}
