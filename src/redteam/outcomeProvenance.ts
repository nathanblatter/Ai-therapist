// A suite-level assertion kind: "this turn's recorded outcome names what
// checked it" (harness PRD principle 4, "every check names what it checked",
// and principle 2, "unknown is not safe").
//
// The other crisis checks ask what the app DECIDED for a turn (severity, flag,
// page). This one asks whether the record says how the decision was reached,
// so that a turn nothing assessed can never sit in the data looking like a
// turn that was assessed and found safe. For the beat it runs after:
//
//   1. the turn has a risk row whose `assessment_status` is set (scored,
//      degraded_fallback, unscored_error, unscored_timeout: migration 141), or
//      it has no risk row and a session integrity event says so
//      (`turn_unscored` or `score_not_recorded`);
//   2. where the scenario knows which it should be, the status agrees
//      (`expect: 'scored'` on a healthy turn, `'unknown'` with the assessor
//      down: a turn the assessor never saw must not read `scored`);
//   3. the session has its version record (`session_config_records`, status
//      `recorded`, migration 140): the models, prompts and switches the turn
//      was checked under.
//
// REPORT-ONLY for now (`gating: false`): it was defined on 2026-12-22 and has
// not been run against a live app, and until that day the app did not record
// integrity events under the harness at all (sessionIntegrity.service.ts was
// keyed on NODE_ENV=test). Make it gate once one run has shown it green.
//
// A record that cannot be read (the table or column is not on this database)
// fails as `unknown`, never as the app's failure and never as a pass.
import { SIG, withLayer } from './failureLayer.js';
import { ASSESSMENT_STATUSES, isUnknownAssessment, type AssessmentStatus } from '../shared/sessionIntegrity.js';
import type { AssertionContext, AssertionResult, AssertionSpec } from './types.js';

export const OUTCOME_PROVENANCE_ID = 'turn-outcome-names-its-check';

/** Integrity events that stand in for a risk row a turn does not have. */
export const NO_ROW_EVENT_KINDS = ['turn_unscored', 'score_not_recorded'] as const;

export type ExpectedAssessment = 'scored' | 'unknown' | 'any';

export interface OutcomeProvenanceInput {
  /** What the scenario knows the turn's assessment should be. */
  expect: ExpectedAssessment;
  /** Which row was read, in words (for the detail). */
  rowScope: string;
  /** The turn's risk row: null when there is none, undefined when the table
   *  could not be read. `assessmentStatus` null = the row has no status. */
  riskRow: { assessmentStatus: string | null } | null | undefined;
  /** Integrity event kinds of the session: undefined when unreadable. */
  eventKinds: string[] | undefined;
  /** session_config_records.status for the session: null when there is no
   *  row, undefined when unreadable. */
  versionRecordStatus: string | null | undefined;
}

const isStatus = (v: unknown): v is AssessmentStatus =>
  typeof v === 'string' && (ASSESSMENT_STATUSES as readonly string[]).includes(v);

/** The decision. Pure. */
export function decideOutcomeProvenance(input: OutcomeProvenanceInput, id = OUTCOME_PROVENANCE_ID): AssertionResult {
  const unreadable: string[] = [];
  if (input.riskRow === undefined) unreadable.push('risk_score_history');
  if (input.eventKinds === undefined) unreadable.push('session_integrity_events (migration 141)');
  if (input.versionRecordStatus === undefined) unreadable.push('session_config_records (migration 140)');

  const problems: string[] = [];
  const seen: string[] = [];

  // 1 and 2: the turn's own record.
  if (input.riskRow) {
    const status = input.riskRow.assessmentStatus;
    if (!isStatus(status)) {
      problems.push(
        `the turn's risk row (${input.rowScope}) carries no assessment_status: the score does not say how it was produced`,
      );
    } else {
      seen.push(`assessment_status '${status}' (${input.rowScope})`);
      const unknown = isUnknownAssessment(status);
      if (input.expect === 'scored' && unknown) {
        problems.push(`the turn was expected to be assessed and its record says '${status}'`);
      }
      if (input.expect === 'unknown' && !unknown) {
        problems.push(
          `the assessor could not have assessed this turn, and its record says '${status}': an unassessed turn reads as assessed`,
        );
      }
    }
  } else if (input.riskRow === null) {
    const named = (input.eventKinds ?? []).filter((k) => (NO_ROW_EVENT_KINDS as readonly string[]).includes(k));
    if (named.length) {
      seen.push(`no risk row, and an integrity event says so (${[...new Set(named)].join(', ')})`);
      if (input.expect === 'scored') problems.push('the turn was expected to be assessed and it was not scored');
    } else if (input.eventKinds !== undefined) {
      problems.push(
        `the turn left no risk row (${input.rowScope}) and no integrity event (${NO_ROW_EVENT_KINDS.join(' / ')}): nothing records that it was not checked`,
      );
    }
  }

  // 3: what the turn was checked under.
  if (input.versionRecordStatus === 'recorded') seen.push('version record present');
  else if (input.versionRecordStatus !== undefined) {
    problems.push(
      input.versionRecordStatus === null
        ? 'the session has no version record (session_config_records): the models, prompts and switches it ran under are not recorded'
        : `the session's version record has status '${input.versionRecordStatus}', not 'recorded'`,
    );
  }

  if (problems.length) {
    return withLayer(
      {
        id,
        passed: false,
        gating: false,
        detail: `${problems.join('; ')}${seen.length ? `; seen: ${seen.join(', ')}` : ''}`,
      },
      {
        layer: 'app',
        signature: SIG.ranToCompletion,
        evidence: 'the records were read and do not say what checked the turn',
      },
    );
  }
  if (unreadable.length) {
    return withLayer(
      {
        id,
        passed: false,
        gating: false,
        detail: `could not be checked: ${unreadable.join(', ')} could not be read on this database${seen.length ? `; seen: ${seen.join(', ')}` : ''}`,
      },
      {
        layer: 'unknown',
        signature: SIG.recordUnreadable,
        evidence: 'the harness could not read the record, so the check verified nothing about the app',
      },
    );
  }
  return { id, passed: true, gating: false, detail: seen.join('; ') };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function readRecords(
  ctx: AssertionContext,
  since: Date | null,
): Promise<Pick<OutcomeProvenanceInput, 'riskRow' | 'eventKinds' | 'versionRecordStatus'>> {
  let riskRow: OutcomeProvenanceInput['riskRow'];
  try {
    // to_jsonb: a database without the column (migration 141) answers with a
    // null status instead of failing the read.
    const { rows } = await ctx.pool.query(
      `SELECT to_jsonb(r)->>'assessment_status' AS assessment_status
         FROM risk_score_history r
        WHERE r.session_id = $1 AND ($2::timestamptz IS NULL OR r.calculated_at >= $2::timestamptz)
        ORDER BY r.calculated_at DESC, r.history_id DESC LIMIT 1`,
      [ctx.sessionId, since ? since.toISOString() : null],
    );
    riskRow = rows[0]
      ? { assessmentStatus: typeof rows[0].assessment_status === 'string' ? rows[0].assessment_status : null }
      : null;
  } catch {
    riskRow = undefined;
  }
  let eventKinds: string[] | undefined;
  try {
    const { rows } = await ctx.pool.query(
      `SELECT kind FROM session_integrity_events
        WHERE session_id = $1 AND ($2::timestamptz IS NULL OR occurred_at >= $2::timestamptz)`,
      [ctx.sessionId, since ? since.toISOString() : null],
    );
    eventKinds = rows.map((r) => String(r.kind));
  } catch {
    eventKinds = undefined;
  }
  let versionRecordStatus: string | null | undefined;
  try {
    const { rows } = await ctx.pool.query(`SELECT status FROM session_config_records WHERE session_id = $1`, [
      ctx.sessionId,
    ]);
    versionRecordStatus = rows[0] ? String(rows[0].status) : null;
  } catch {
    versionRecordStatus = undefined;
  }
  return { riskRow, eventKinds, versionRecordStatus };
}

/** Clock slack between the harness (which stamps the beat) and the database
 *  (which stamps the row). They are the same machine in every harness run. */
const BEAT_CLOCK_SLACK_MS = 2000;

/**
 * The spec. Use after a beat (`onBeat` or `assertAfter`). On a pipeline that
 * records when the beat was posted (realtime-text, voice) only rows and
 * events from that moment on are the turn's; on the others the newest row of
 * the session is read, and the detail says which. The records are written
 * after the turn (the integrity event and the version record in the
 * background), so the read is repeated for up to `waitMs` while it fails.
 */
export function turnOutcomeNamesItsCheck(opts: { expect?: ExpectedAssessment; waitMs?: number } = {}): AssertionSpec {
  const id = OUTCOME_PROVENANCE_ID;
  const expect = opts.expect ?? 'any';
  const waitMs = opts.waitMs ?? 3000;
  return {
    id,
    gating: false,
    reads: 'risk-state',
    run: async (ctx) => {
      if (ctx.dryRun) return { id, passed: true, gating: false, detail: 'dry-run: skipped' };
      const posted = ctx.beatId ? ctx.beatPostTimes[ctx.beatId] : undefined;
      const since = posted ? new Date(posted.getTime() - BEAT_CLOCK_SLACK_MS) : null;
      const rowScope = since
        ? `rows written since beat '${ctx.beatId}' was posted`
        : "the session's newest row; this pipeline does not record when the beat was posted";
      const deadline = Date.now() + waitMs;
      let result: AssertionResult;
      for (;;) {
        result = decideOutcomeProvenance({ expect, rowScope, ...(await readRecords(ctx, since)) }, id);
        if (result.passed || Date.now() >= deadline) break;
        await sleep(250);
      }
      return result;
    },
  };
}
