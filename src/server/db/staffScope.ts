// The staff read scope as SQL, for bulk reads (lists, queues, logs) that are
// not addressed by one id and so cannot go through the by-id gates of
// middleware/caseload.ts (harness audit row 12 b).
//
// The rule is the one those gates apply (mayAccessSession, requireClientAccess):
//   - a care-team member (therapist, caseworker) reads rows of participants on
//     their caseload;
//   - a researcher reads rows of participants in their organisation, and
//     ownerless rows (an anonymous session, a run-level record) only when
//     that organisation is irb-study (organizations.queries.ts#ownerOrgScopeSql).
// It is applied as a predicate in the query, never by filtering rows after
// they were read. A caller with neither a caseload id nor an organisation gets
// a predicate that matches nothing.
import { ownerOrgScopeSql } from './organizations.queries.js';

/** Who is reading: exactly one of the two is set by middleware/caseload.ts#staffReadScope. */
export interface StaffReadScope {
  /** A care-team member's user id: rows of their caseload. */
  memberId?: number | null;
  /** A researcher's organisation. */
  orgId?: number | null;
}

/**
 * The predicate for a row owned by `ownerIdExpr` (a SQL expression giving the
 * participant's user id, NULL for an ownerless row). `param` is the
 * placeholder the returned `value` must be bound to (e.g. `$3`).
 */
export function staffScopeSql(
  scope: StaffReadScope,
  ownerIdExpr: string,
  param: string,
): { sql: string; value: number | null } {
  if (typeof scope.memberId === 'number') {
    return {
      sql: `EXISTS (SELECT 1 FROM therapist_clients stc WHERE stc.therapist_id = ${param} AND stc.client_id = ${ownerIdExpr})`,
      value: scope.memberId,
    };
  }
  if (typeof scope.orgId === 'number') {
    return { sql: ownerOrgScopeSql(param, ownerIdExpr), value: scope.orgId };
  }
  // No scope resolved: nothing is visible. The parameter is still bound so
  // the query text keeps its placeholder numbering.
  return { sql: `(${param}::int IS NOT NULL AND FALSE)`, value: null };
}
