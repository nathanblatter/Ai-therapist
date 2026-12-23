// Session integrity flags as small labelled badges (harness PRD R2): what
// could not be established about a session, so a reviewer sees it before
// reading the transcript and a researcher can exclude the session. Used by the
// session list and Session Detail. Backed by the derived view
// session_integrity_flags; the vocabulary is src/shared/sessionIntegrity.ts.
//
// Three states, never collapsed: flags raised, clean (the records exist and
// none is raised), and NOT RECORDED (the database predates migration 141, or
// the read failed). "Not recorded" is said in words and is not shown as clean.
import {
  AlertTriangle,
  CheckCircle,
  CheckSquare,
  CloudOff,
  CornerDownRight,
  EyeOff,
  HelpCircle,
  MinusCircle,
  Scissors,
  Sliders,
  WifiOff,
  XCircle,
  type Icon,
} from 'react-feather';
import {
  INTEGRITY_FLAG_DESCRIPTION,
  INTEGRITY_FLAG_LABEL,
  OPTIONAL_INTEGRITY_FLAGS,
  raisedIntegrityFlags,
  type IntegrityFlag,
  type SessionIntegrityFlags,
} from '../../../shared/sessionIntegrity';

const FLAG_ICON: Record<IntegrityFlag, Icon> = {
  vendor_cut: Scissors,
  unscored_turn: HelpCircle,
  assessor_degraded: CloudOff,
  redaction_failed: EyeOff,
  handoff_incomplete: CornerDownRight,
  risk_check_undelivered: XCircle,
  sideband_gap: WifiOff,
  pipeline_error: AlertTriangle,
  version_record_missing: Sliders,
  ladder_not_confirmed: CheckSquare,
};

/** The colour of everything "unknown" in the admin UI: not the none/low green
 *  or gray, not the medium amber, not the high red. Always with an icon and a
 *  label, never colour alone. */
export const UNKNOWN_BADGE_CLASS = 'bg-violet-100 text-violet-900 border border-violet-300';

const COUNT_OF: Partial<Record<IntegrityFlag, keyof SessionIntegrityFlags>> = {
  unscored_turn: 'n_unscored_turns',
  assessor_degraded: 'n_degraded_turns',
  redaction_failed: 'n_redaction_failed_messages',
};

export interface IntegrityBadge {
  flag: IntegrityFlag;
  label: string;
  title: string;
}

export type IntegritySummary =
  | { state: 'not_recorded'; badges: []; notRecorded: [] }
  | { state: 'clean'; badges: []; notRecorded: [] }
  // Nothing is raised among the flags that are recorded, and at least one flag
  // is not recorded on this database: not clean, and not flagged either.
  | { state: 'partly_recorded'; badges: []; notRecorded: IntegrityFlag[] }
  | { state: 'flagged'; badges: IntegrityBadge[]; notRecorded: IntegrityFlag[] };

/**
 * What to show for a session's flags. `flags` null or undefined = not
 * recorded (never clean). A single flag that is null (its view column is not
 * on this database, OPTIONAL_INTEGRITY_FLAGS) is listed in `notRecorded` and
 * keeps the session from reading clean. Exported for tests.
 */
export function integritySummary(flags: Partial<SessionIntegrityFlags> | null | undefined): IntegritySummary {
  if (!flags) return { state: 'not_recorded', badges: [], notRecorded: [] };
  const raised = raisedIntegrityFlags(flags);
  const notRecorded = OPTIONAL_INTEGRITY_FLAGS.filter((flag) => flags[flag] === null);
  if (raised.length === 0) {
    return notRecorded.length === 0
      ? { state: 'clean', badges: [], notRecorded: [] }
      : { state: 'partly_recorded', badges: [], notRecorded };
  }
  return {
    state: 'flagged',
    notRecorded,
    badges: raised.map((flag) => {
      const countKey = COUNT_OF[flag];
      const count = countKey ? Number(flags[countKey] ?? 0) : 0;
      return {
        flag,
        label: count > 1 ? `${INTEGRITY_FLAG_LABEL[flag]} (${count})` : INTEGRITY_FLAG_LABEL[flag],
        title: INTEGRITY_FLAG_DESCRIPTION[flag],
      };
    }),
  };
}

interface IntegrityBadgesProps {
  flags: Partial<SessionIntegrityFlags> | null | undefined;
  /** Show a "Clean" badge when no flag is raised (Session Detail); the list leaves the cell quiet. */
  showClean?: boolean;
}

export default function IntegrityBadges({ flags, showClean = false }: IntegrityBadgesProps) {
  const summary = integritySummary(flags);
  if (summary.state === 'not_recorded') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-gray-100 text-gray-600 border border-gray-300"
        title="Integrity flags are not recorded for this session on this database (migration 141). This is not the same as clean."
        data-testid="integrity-not-recorded"
      >
        <MinusCircle size={12} aria-hidden />
        Not recorded
      </span>
    );
  }
  if (summary.state === 'clean') {
    if (!showClean) return <span className="text-xs text-gray-400">None</span>;
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-gray-100 text-gray-700 border border-gray-300"
        title="No integrity flag is raised for this session."
        data-testid="integrity-clean"
      >
        <CheckCircle size={12} aria-hidden />
        No integrity flags
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap gap-1" data-testid="integrity-badges">
      {summary.notRecorded.map((flag) => (
        <span
          key={`nr-${flag}`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-gray-100 text-gray-600 border border-gray-300"
          title="This flag is not recorded on this database (its migration is not applied). This is not the same as clean."
          data-testid="integrity-flag-not-recorded"
        >
          <MinusCircle size={12} aria-hidden />
          {INTEGRITY_FLAG_LABEL[flag]}: not recorded
        </span>
      ))}
      {summary.badges.map((badge) => {
        const FlagIcon = FLAG_ICON[badge.flag];
        return (
          <span
            key={badge.flag}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium ${UNKNOWN_BADGE_CLASS}`}
            title={badge.title}
          >
            <FlagIcon size={12} aria-hidden />
            {badge.label}
          </span>
        );
      })}
    </span>
  );
}
