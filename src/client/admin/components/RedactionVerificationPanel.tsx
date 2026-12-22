// Data Retention: "redaction is verified before research use" (harness PRD
// R3). How many ended sessions hold content a researcher would not be served
// under the redaction gate, broken down by reason, so that "the count is 0 or
// explained" can be answered from this page. Counted whether or not the gate
// is switched on. A count that could not be made is shown as unknown, never
// as 0.
import { CheckCircle, HelpCircle, Lock } from 'react-feather';
import {
  REDACTION_HOLD_REASONS,
  REDACTION_HOLD_SHORT_LABELS,
  type RedactionHoldReason,
} from '../../../shared/researcherRedactionGate';

export interface UnverifiedBreakdown {
  minAgeMinutes: number;
  sessions: number;
  sessionsByReason: Record<RedactionHoldReason, number>;
  messagesByReason: Record<RedactionHoldReason, number>;
  sessionsStillCrisisFlagged: number;
  oldestEndedAt: string | null;
}

export interface RedactionVerification {
  gate_enabled: boolean;
  /** null: the count could not be made. */
  unverified: UnverifiedBreakdown | null;
}

/** What each reason means and what clears it, in one line. */
const REASON_EXPLANATION: Record<RedactionHoldReason, string> = {
  redaction_failed:
    'Redaction was attempted and failed or its output was rejected. Cleared when the sweep succeeds, or by a manual redaction for rejected messages.',
  redaction_pending: 'No redacted text yet and no error recorded. The 15-minute sweep retries these.',
  leak_check_pending:
    'Redacted, but the leak check has not run on this text (never checked, or edited since). Cleared by a leak check (recheckErroredLeakChecks script with --include-unchecked) or a review in Redaction Review.',
  leak_check_errored:
    'The leak check could not run. Cleared by a re-check (recheckErroredLeakChecks script) or a review in Redaction Review.',
  leak_flagged: 'The leak check says an identifier may remain. Cleared by a review in Redaction Review.',
  legacy_unverified:
    'Text stored in the redacted column without redaction or a check: old notable-moment bookmarks (requeueLegacyNotableMoments script) and staff messages typed into a session.',
  not_redacted:
    'A notable-moment bookmark: the model wrote it from the unredacted conversation and it has no redacted copy. Notable moments are not put through redaction, so these stay withheld (a change to the redaction scope would be needed).',
};

export function unverifiedHeadline(v: RedactionVerification): string {
  if (!v.unverified) return 'Unverified sessions: unknown (the count could not be made; this is not 0)';
  const n = v.unverified.sessions;
  if (n === 0) return '0 ended sessions hold unverified content';
  return `${n} ended session${n === 1 ? ' holds' : 's hold'} content that is not verified for research use`;
}

export default function RedactionVerificationPanel({
  verification,
  formatDate,
}: {
  verification: RedactionVerification;
  formatDate: (iso: string) => string;
}) {
  const u = verification.unverified;
  const clean = u !== null && u.sessions === 0;
  const reasons = u ? REDACTION_HOLD_REASONS.filter((r) => (u.sessionsByReason[r] ?? 0) > 0) : [];
  return (
    <div className="mb-6 bg-white rounded-lg shadow p-4" data-testid="redaction-verification-panel">
      <div className="flex items-start gap-2">
        {u === null ? (
          <HelpCircle size={18} className="text-yellow-600 shrink-0 mt-0.5" aria-hidden="true" />
        ) : clean ? (
          <CheckCircle size={18} className="text-green-600 shrink-0 mt-0.5" aria-hidden="true" />
        ) : (
          <Lock size={18} className="text-navy shrink-0 mt-0.5" aria-hidden="true" />
        )}
        <div className="min-w-0">
          <h3 className="font-semibold text-navy">Redaction verified before research use</h3>
          <p className="text-sm text-gray-800 mt-1" data-testid="redaction-verification-headline">
            {unverifiedHeadline(verification)}
          </p>
          <p className="text-xs text-gray-500 mt-1">
            {verification.gate_enabled
              ? 'The researcher redaction gate is ON: researchers are not served this content (each row shows "pending verification" and why).'
              : 'The researcher redaction gate is OFF: researchers are currently served this content as it is. The count is what the gate would withhold.'}
            {u ? ` Sessions that ended in the last ${u.minAgeMinutes} minutes are not counted yet.` : ''}
          </p>
        </div>
      </div>

      {u && reasons.length > 0 && (
        <table className="mt-3 w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase text-gray-500 border-b">
              <th className="py-1 pr-3 font-medium">Reason</th>
              <th className="py-1 pr-3 font-medium text-right">Sessions</th>
              <th className="py-1 pr-3 font-medium text-right">Messages</th>
              <th className="py-1 font-medium">What it means</th>
            </tr>
          </thead>
          <tbody>
            {reasons.map((r) => (
              <tr key={r} className="border-b last:border-0 align-top" data-testid={`unverified-reason-${r}`}>
                <td className="py-1.5 pr-3 font-medium text-gray-800 whitespace-nowrap">
                  {REDACTION_HOLD_SHORT_LABELS[r]}
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{u.sessionsByReason[r]}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{u.messagesByReason[r] ?? 0}</td>
                <td className="py-1.5 text-xs text-gray-600">{REASON_EXPLANATION[r]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {u && u.sessions > 0 && (
        <p className="text-xs text-gray-500 mt-2">
          A session with more than one reason is counted under each.
          {u.oldestEndedAt ? ` The oldest of these sessions ended ${formatDate(u.oldestEndedAt)}.` : ''}
          {u.sessionsStillCrisisFlagged > 0
            ? ` ${u.sessionsStillCrisisFlagged} of them still ${u.sessionsStillCrisisFlagged === 1 ? 'carries' : 'carry'} a crisis flag: researchers keep the crisis-response view of a flagged session, unverified content included, until a member of staff removes the flag.`
            : ''}
        </p>
      )}
    </div>
  );
}
