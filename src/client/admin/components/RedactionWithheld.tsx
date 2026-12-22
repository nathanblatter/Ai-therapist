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
} from '../../../shared/researcherRedactionGate';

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
