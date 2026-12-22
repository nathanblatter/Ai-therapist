// The red-team harness's reserved name prefix (harness audit row 22). In its
// own module, with no imports, so the suites that mock utils/harness.js are
// not affected (harnessReservedNames.test.ts pins that HARNESS_USERNAME and
// the SQL rule agree with it).

/**
 * The name prefix that marks a red-team harness account (HARNESS_USERNAME,
 * redteam/memoryFixtures) and an ownerless harness session id
 * (`redteam_rt_...`, src/redteam/cli.ts). db/paging.queries harnessSessionSql
 * classes a session by it, and a harness session never pages, never costs a
 * paid re-score, is left out of the integrity filters and is left out of the
 * dataset export. So nobody else may hold a name under it (harness audit row
 * 22): a participant who registered as `redteam_x`, or an anonymous caller
 * who logged against a session id `redteam_x`, would be classed as test
 * output and lose every one of those protections.
 */
export const HARNESS_NAME_PREFIX = 'redteam_';

/** True for a username or session id under the harness prefix. Case is
 *  ignored (the SQL match is case-sensitive, so this reserves a superset). */
export function isHarnessReservedName(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase().startsWith(HARNESS_NAME_PREFIX);
}
