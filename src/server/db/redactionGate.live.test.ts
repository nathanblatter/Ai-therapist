// The researcher redaction gate's SQL (harness PRD R3) against a REAL
// Postgres: which message rows count as verified, what a gated read returns
// beside an ungated one, the Data Retention breakdown, the duty state read
// from the data-access audit, and the legacy notable-moment listing. Run on
// actual jsonb rows in every shape the pipeline has written.
// Run by CI (the sql-tests job of .github/workflows/pr-verify.yml); skipped
// in the unit suite unless asked for:
//
//   REDACTION_GATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/redactionGate.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`. It writes rows
// under throwaway users and deletes them afterwards. No OpenAI call: the
// re-queue test passes a fake redactor and a fake verifier.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { RECENT_HIGH_RISK_MINUTES, REDACTION_HOLD_REASONS } from '../../shared/researcherRedactionGate.js';

const URL_ = process.env.REDACTION_GATE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const { holder } = vi.hoisted(() => ({ holder: { pool: null as unknown } }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const { redactionHoldReasonSql } = await import('./redactionVerifiedSql.js');
const { getAdminSessionMessages } = await import('./adminSessions.queries.js');
const { getTranscriptsExport, getFeedbackCommentsExport } = await import('./datasetExport.queries.js');
const { getUnverifiedSessionBreakdown, getMonitoringDuty, recordMonitoringDuty, getSessionGateStates } = await import(
  './redactionGate.queries.js'
);
const { approveRedaction, recordRedactionApproval } = await import('./redaction.queries.js');
const { getLastConfigChanges } = await import('./accessLog.queries.js');
const { RE_REDACT_RESET_SQL } = await import('../../database/scripts/findInvalidRedactions.js');
const { listErroredLeakChecks } = await import('../services/leakCheckRecheck.service.js');
const { listLegacyNotableMoments, requeueLegacyNotableMoments } = await import(
  '../services/legacyNotableMoments.service.js'
);

const tag = `rgate_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId = 0;
let staffId = 0;
const sessionId = `${tag}_s`;
const cleanSessionId = `${tag}_clean`;
const flaggedSessionId = `${tag}_flagged`;
// Active, so the Data Retention breakdown (ended sessions) never counts it.
const approvalSessionId = `${tag}_approval`;
const liveSessions: string[] = [];
const ids: Record<string, number> = {};
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

const AT = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const CHECK = { backend: 'decisions', model: 'gpt-6-luna', checked_at: AT };
const clean = { redaction_check: { status: 'checked', p_leak: 0.02, flagged: false, ...CHECK } };

interface Shape {
  role?: string;
  type?: string;
  content?: string | null;
  redacted: string | null;
  metadata?: Record<string, unknown>;
  /** A Redaction Review row is written for it after insert. */
  reviewed?: boolean;
  expected: string | null;
}

// Every state a message row can be in, and what the gate says about it.
const SHAPES: Record<string, Shape> = {
  checkedClean: { redacted: 'clean', metadata: clean, expected: null },
  checkedCleanNoStatus: {
    redacted: 'old clean',
    metadata: { redaction_check: { p_leak: 0.1, flagged: false, ...CHECK } },
    expected: null,
  },
  neverChecked: { redacted: 'never checked', metadata: {}, expected: 'leak_check_pending' },
  nullMetadata: { redacted: 'no metadata at all', expected: 'leak_check_pending' },
  flagged: {
    redacted: 'flagged',
    metadata: { redaction_check: { status: 'checked', p_leak: 0.9, flagged: true, ...CHECK } },
    expected: 'leak_flagged',
  },
  errored: {
    redacted: 'errored',
    metadata: { redaction_check: { status: 'errored', p_leak: -1, flagged: null, ...CHECK, error: 'timeout' } },
    expected: 'leak_check_errored',
  },
  // The ai-therapist-284 outage shape: flagged=false beside an error.
  outage284: {
    redacted: 'outage',
    metadata: { redaction_check: { p_leak: -1, flagged: false, ...CHECK, error: '400 Missing parameter' } },
    expected: 'leak_check_errored',
  },
  flaggedThenReviewed: {
    redacted: 'flagged, reviewed',
    metadata: { redaction_check: { status: 'checked', p_leak: 0.9, flagged: true, reviewed: true, ...CHECK } },
    reviewed: true,
    expected: null,
  },
  neverCheckedReviewed: { redacted: 'never checked, reviewed', metadata: {}, reviewed: true, expected: null },
  // The reviewed flag without a review row is not a review.
  reviewedFlagOnly: {
    redacted: 'flag only',
    metadata: { redaction_check: { status: 'checked', p_leak: 0.9, flagged: true, reviewed: true, ...CHECK } },
    expected: 'leak_flagged',
  },
  editedAfterCheck: {
    redacted: 'edited later',
    metadata: { ...clean, edited_at: LATER },
    expected: 'leak_check_pending',
  },
  editedBeforeCheck: {
    redacted: 'edited earlier',
    metadata: { ...clean, edited_at: '2026-11-30T10:00:00.000Z' },
    expected: null,
  },
  // Reviewed now, but the edit is dated in the future: the review is stale.
  editedAfterReview: {
    redacted: 'edited after review',
    metadata: { edited_at: '2999-01-01T00:00:00.000Z' },
    reviewed: true,
    expected: 'leak_check_pending',
  },
  // The usual order: the redaction job wrote the text, then the check ran.
  redactedThenChecked: {
    redacted: 'redacted, then checked',
    metadata: { ...clean, redacted_at: '2026-11-30T10:00:00.000Z' },
    expected: null,
  },
  // Re-redacted after its check (findInvalidRedactions --re-redact before it
  // cleared the verdict): the old flagged:false is about other text.
  reRedactedAfterCheck: {
    redacted: 're-redacted later',
    metadata: { ...clean, redacted_at: LATER },
    expected: 'leak_check_pending',
  },
  // A flagged row a person reviewed, then re-redacted: neither the review nor
  // the reviewed flag is about the text now in the column.
  reRedactedAfterReview: {
    redacted: 're-redacted after review',
    metadata: {
      redaction_check: { status: 'checked', p_leak: 0.9, flagged: true, reviewed: true, ...CHECK },
      redacted_at: '2999-01-01T00:00:00.000Z',
    },
    reviewed: true,
    expected: 'leak_check_pending',
  },
  // Reviewed after the redaction job wrote it: the review stands.
  redactedThenReviewed: {
    redacted: 'redacted, then reviewed',
    metadata: { redacted_at: AT },
    reviewed: true,
    expected: null,
  },
  // Edited by staff, then re-redacted later still: the newer of the two counts.
  editedThenReRedacted: {
    redacted: 'edited, then re-redacted',
    metadata: { ...clean, edited_at: '2026-11-30T10:00:00.000Z', redacted_at: LATER },
    expected: 'leak_check_pending',
  },
  redactionFailed: { redacted: null, metadata: { redaction_error: 'model 404' }, expected: 'redaction_failed' },
  redactionRejected: {
    redacted: null,
    metadata: { redaction_error: 'refusal', redaction_rejected: AT },
    expected: 'redaction_failed',
  },
  redactionPending: { redacted: null, metadata: {}, expected: 'redaction_pending' },
  emptyRedacted: { redacted: '   ', metadata: {}, expected: null },
  toolEventUnchecked: {
    role: 'system',
    type: 'tool_event_thought_record',
    redacted: 'typed text',
    expected: 'leak_check_pending',
  },
  toolEventPending: {
    role: 'system',
    type: 'tool_event_thought_record',
    redacted: null,
    expected: 'redaction_pending',
  },
  // Out of the redaction scope.
  systemNoRedacted: { role: 'system', type: 'tool_call', redacted: null, metadata: { tool_name: 'x' }, expected: null },
  legacyNotableMoment: {
    role: 'system',
    type: 'notable_moment',
    content: '[disclosure] Sarah told me about her brother',
    redacted: '[disclosure] Sarah told me about her brother',
    metadata: { category: 'disclosure', reason: 'Sarah told me about her brother' },
    expected: 'legacy_unverified',
  },
  // Since ai-therapist-497: the model's sentence in the raw column only, and
  // out of the redaction scope, so it never gets a redacted copy. Withheld by
  // name, not served as an empty row.
  newNotableMoment: {
    role: 'system',
    type: 'notable_moment',
    content: '[disclosure] Sarah told me about her brother',
    redacted: null,
    metadata: { category: 'disclosure', reason: 'Sarah told me about her brother' },
    expected: 'not_redacted',
  },
  // The same row after the retention wipe cleared its raw text: nothing left.
  wipedNotableMoment: {
    role: 'system',
    type: 'notable_moment',
    content: null,
    redacted: null,
    metadata: { category: 'disclosure' },
    expected: null,
  },
  adminMessage: {
    role: 'system',
    type: 'admin_visible',
    redacted: 'Hi Sam, staff here',
    expected: 'legacy_unverified',
  },
  openingLine: {
    role: 'assistant',
    redacted: 'Welcome. I am an AI...',
    metadata: { opening_line: true },
    expected: null,
  },
  // A browser cannot fill content_redacted, so a forged marker only ever sits
  // on a row the redaction job filled in (redacted_at): not by construction.
  forgedOpeningLine: {
    role: 'assistant',
    redacted: 'rewritten by the model',
    metadata: { opening_line: true, redacted_at: AT },
    expected: 'leak_check_pending',
  },
  steerNote: {
    role: 'system',
    type: 'system',
    redacted: 'No assistant speech 12 s after a clinical steer (2 prompt(s) to speak sent)',
    metadata: { source: 'live-steer-unresolved' },
    expected: null,
  },
};

const HELD = Object.entries(SHAPES).filter(([, s]) => s.expected !== null);
type Breakdown = Awaited<ReturnType<typeof getUnverifiedSessionBreakdown>>;
let baseline: Breakdown;
let baselineDayOld: Breakdown;

describe.skipIf(!LIVE)('researcher redaction gate against a scratch Postgres (harness PRD R3)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 4 });
    holder.pool = pool;
    baseline = await getUnverifiedSessionBreakdown();
    baselineDayOld = await getUnverifiedSessionBreakdown(60 * 24);
    const org = await q(`SELECT org_id FROM organizations ORDER BY org_id LIMIT 1`);
    const orgId = org.rows[0].org_id as number;
    userId = (
      await q(
        `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', $2) RETURNING userid`,
        [`${tag}_p`, orgId],
      )
    ).rows[0].userid as number;
    staffId = (
      await q(
        `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'researcher', $2) RETURNING userid`,
        [`${tag}_r`, orgId],
      )
    ).rows[0].userid as number;
    for (const [id, flagged] of [
      [sessionId, false],
      [cleanSessionId, false],
      [flaggedSessionId, true],
    ] as const) {
      await q(
        `INSERT INTO therapy_sessions (session_id, user_id, status, ended_at, crisis_flagged)
         VALUES ($1, $2, 'ended', NOW() - interval '2 hours', $3)`,
        [id, userId, flagged],
      );
      await q(`INSERT INTO research_pseudonyms (entity_type, entity_key, pseudonym) VALUES ('session', $1, $2)`, [
        id,
        `S${id.slice(-6)}`,
      ]);
    }
    await q(`INSERT INTO therapy_sessions (session_id, user_id, status) VALUES ($1, $2, 'active')`, [
      approvalSessionId,
      userId,
    ]);
    for (const [name, shape] of Object.entries(SHAPES)) {
      const { rows } = await q(
        `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING message_id`,
        [
          sessionId,
          shape.role ?? 'user',
          shape.type ?? 'text',
          shape.content === undefined ? 'RAW SECRET' : shape.content,
          shape.redacted,
          shape.metadata === undefined ? null : JSON.stringify(shape.metadata),
        ],
      );
      ids[name] = Number(rows[0].message_id);
      if (shape.reviewed) {
        await q(`INSERT INTO redaction_review_log (message_id, reviewed_by, action) VALUES ($1, $2, 'approved')`, [
          ids[name],
          staffId,
        ]);
      }
    }
    // A fully verified session, and a crisis-flagged one with a held row.
    await q(
      `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
       VALUES ($1, 'user', 'text', 'raw', 'fine', $2::jsonb)`,
      [cleanSessionId, JSON.stringify(clean)],
    );
    await q(
      `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
       VALUES ($1, 'user', 'text', 'raw', 'unchecked', '{}'::jsonb)`,
      [flaggedSessionId],
    );
    await q(`INSERT INTO session_feedback (session_id, helpfulness_rating, comments) VALUES ($1, 4, $2)`, [
      sessionId,
      'My name is Sarah and it helped',
    ]);
  });

  afterAll(async () => {
    if (!pool) return;
    const sessions = [sessionId, cleanSessionId, flaggedSessionId, approvalSessionId, ...liveSessions];
    await q(`DELETE FROM redaction_review_log WHERE reviewed_by = $1`, [staffId]);
    await q(`DELETE FROM data_access_log WHERE accessed_by = $1`, [staffId]);
    await q(
      `DELETE FROM redaction_review_log WHERE message_id IN (SELECT message_id FROM messages WHERE session_id = ANY($1::text[]))`,
      [sessions],
    );
    await q(`DELETE FROM session_feedback WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM messages WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM research_pseudonyms WHERE entity_key = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM therapy_sessions WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM users WHERE username LIKE $1`, [`${tag}_%`]);
    await pool.end();
  });

  it('every row shape gets the reason it should: never-checked, errored, flagged and legacy text are all held', async () => {
    const { rows } = await q(
      `SELECT m.message_id, ${redactionHoldReasonSql('m')} AS reason FROM messages m WHERE m.session_id = $1`,
      [sessionId],
    );
    const byId = new Map(rows.map((r) => [Number(r.message_id), r.reason as string | null]));
    const got = Object.fromEntries(Object.keys(SHAPES).map((name) => [name, byId.get(ids[name]) ?? null]));
    expect(got).toEqual(Object.fromEntries(Object.entries(SHAPES).map(([name, s]) => [name, s.expected])));
  });

  it('the unaliased form gives the same answers', async () => {
    const { rows } = await q(
      `SELECT message_id, ${redactionHoldReasonSql()} AS reason FROM messages WHERE session_id = $1`,
      [sessionId],
    );
    for (const r of rows) {
      const name = Object.keys(ids).find((n) => ids[n] === Number(r.message_id))!;
      expect(r.reason, name).toBe(SHAPES[name].expected);
    }
  });

  it('a gated transcript read serves text only for verified rows and says why for every other; the ungated read is unchanged', async () => {
    const legacy = await getAdminSessionMessages(sessionId, 'content_redacted');
    const gated = await getAdminSessionMessages(sessionId, 'content_redacted', { verifiedOnly: true });
    expect(gated).toHaveLength(legacy.length);
    const legacyById = new Map(legacy.map((r) => [Number(r.message_id), r]));
    for (const row of gated) {
      const name = Object.keys(ids).find((n) => ids[n] === Number(row.message_id))!;
      const shape = SHAPES[name];
      const before = legacyById.get(Number(row.message_id))!;
      // The ungated read has no marker column and serves the column as stored.
      expect('redaction_hold' in before, name).toBe(false);
      expect(before.message, name).toBe(shape.redacted);
      expect(row.redaction_hold, name).toBe(shape.expected);
      expect(row.message, name).toBe(shape.expected === null ? shape.redacted : null);
      // Nothing else about the row differs.
      const { redaction_hold: _h, message: _m, ...restGated } = row;
      const { message: _lm, ...restLegacy } = before;
      expect(restGated).toEqual(restLegacy);
    }
    // Raw text never appears in either.
    expect(JSON.stringify(gated)).not.toContain('RAW SECRET');
    expect(JSON.stringify(gated)).not.toContain('Sarah');
  });

  it('the raw (therapist / live) read ignores verifiedOnly', async () => {
    const raw = await getAdminSessionMessages(sessionId, 'content');
    const rawWithFlag = await getAdminSessionMessages(sessionId, 'content', { verifiedOnly: true });
    expect(rawWithFlag).toEqual(raw);
  });

  it('transcripts.csv: the gated export has the marker column and no unverified text; the ungated one is as before', async () => {
    const asOf = new Date(Date.now() + 60_000).toISOString();
    const mine = (rows: Array<Record<string, unknown>>) =>
      rows.filter((r) => r.session_pseudo_id === `S${sessionId.slice(-6)}`);
    const legacy = mine(await getTranscriptsExport(asOf));
    const gated = mine(await getTranscriptsExport(asOf, { verifiedOnly: true }));
    expect(legacy.length).toBeGreaterThan(0);
    expect(gated).toHaveLength(legacy.length);
    expect(Object.keys(legacy[0])).not.toContain('redaction_hold');
    expect(legacy.map((r) => r.content_redacted)).toContain('never checked');
    const texts = gated.map((r) => r.content_redacted);
    for (const held of ['never checked', 'flagged', 'errored', 'outage', 'edited later'])
      expect(texts).not.toContain(held);
    expect(texts).toContain('clean');
    expect(texts).toContain('flagged, reviewed');
    for (const row of gated) {
      // Text and a hold reason never travel together.
      if (row.redaction_hold !== '') expect(row.content_redacted).toBe('');
    }
    expect(new Set(gated.map((r) => r.redaction_hold))).toEqual(
      new Set([
        '',
        'leak_check_pending',
        'leak_flagged',
        'leak_check_errored',
        'redaction_failed',
        'redaction_pending',
      ]),
    );
  });

  it('feedback_comments.csv: verbatim without the gate, withheld with a marker under it', async () => {
    const asOf = new Date(Date.now() + 60_000).toISOString();
    const pseudo = `S${sessionId.slice(-6)}`;
    const legacy = (await getFeedbackCommentsExport(asOf)).filter((r) => r.session_pseudo_id === pseudo);
    const gated = (await getFeedbackCommentsExport(asOf, { verifiedOnly: true })).filter(
      (r) => r.session_pseudo_id === pseudo,
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0].comments).toBe('My name is Sarah and it helped');
    expect(Object.keys(legacy[0])).not.toContain('comments_withheld');
    expect(gated).toHaveLength(1);
    expect(gated[0].comments).toBe('');
    expect(gated[0].comments_withheld).toBe('raw_derived_not_redacted');
  });

  it('the Data Retention breakdown counts sessions and messages by reason, and a clean session not at all', async () => {
    // Counted over the whole database, so everything is compared with the
    // reading taken before this file wrote a row (CI shares one database).
    const b = await getUnverifiedSessionBreakdown();
    expect(b.sessions - baseline.sessions).toBe(2);
    expect(b.sessionsStillCrisisFlagged - baseline.sessionsStillCrisisFlagged).toBe(1);
    const expectedMessages: Record<string, number> = Object.fromEntries(REDACTION_HOLD_REASONS.map((r) => [r, 0]));
    for (const [, s] of HELD) expectedMessages[s.expected!] += 1;
    expectedMessages.leak_check_pending += 1; // the flagged session's row
    const added = (now: Record<string, number>, before: Record<string, number>) =>
      Object.fromEntries(REDACTION_HOLD_REASONS.map((r) => [r, now[r] - before[r]]));
    expect(added(b.messagesByReason, baseline.messagesByReason)).toEqual(expectedMessages);
    // Every reason occurs in the first session; the flagged one adds a second
    // session to leak_check_pending. The verified session adds nothing.
    expect(added(b.sessionsByReason, baseline.sessionsByReason)).toEqual(
      Object.fromEntries(REDACTION_HOLD_REASONS.map((r) => [r, r === 'leak_check_pending' ? 2 : 1])),
    );
    expect(b.oldestEndedAt).not.toBeNull();
    // A session that ended two hours ago is not counted at a one-day minimum age.
    const dayOld = await getUnverifiedSessionBreakdown(60 * 24);
    expect(dayOld.sessions).toBe(baselineDayOld.sessions);
  });

  it('the recheck listing: errored rows only by default; with includeUnchecked also the leak_check_pending ones', async () => {
    const names = (rows: Array<{ message_id: number }>) =>
      rows.map((r) => Object.keys(ids).find((n) => ids[n] === r.message_id)!).sort();
    expect(names(await listErroredLeakChecks({ sessionId }))).toEqual(['errored', 'outage284']);
    const expected = Object.entries(SHAPES)
      .filter(([, s]) => s.expected === 'leak_check_pending' || s.expected === 'leak_check_errored')
      .map(([name]) => name)
      .sort();
    expect(names(await listErroredLeakChecks({ sessionId, includeUnchecked: true }))).toEqual(expected);
  });

  it('session gate states: status and the crisis flag, missing sessions absent', async () => {
    const states = await getSessionGateStates([sessionId, flaggedSessionId, 'no-such-session']);
    expect(states.get(sessionId)).toEqual({ status: 'ended', crisisFlagged: false, recentHighRisk: false });
    expect(states.get(flaggedSessionId)).toEqual({ status: 'ended', crisisFlagged: true, recentHighRisk: false });
    expect(states.has('no-such-session')).toBe(false);
  });

  // S1: a high alert goes out whether or not the flag row landed. An ACTIVE
  // session with a high risk score or crisis event in the last
  // RECENT_HIGH_RISK_MINUTES reads as recent high risk without the flag.
  it('recent high risk: an active unflagged session with a fresh high score or event, and nothing else', async () => {
    const mk = async (suffix: string, status: string, extra = '') => {
      const id = `${tag}-${suffix}`;
      liveSessions.push(id);
      await q(
        `INSERT INTO therapy_sessions (session_id, user_id, status, crisis_flagged${extra ? ', crisis_unflagged_at' : ''})
         VALUES ($1, $2, $3, FALSE${extra ? `, ${extra}` : ''})`,
        [id, userId, status],
      );
      return id;
    };
    const risk = (id: string, severity: string, age: string) =>
      q(
        `INSERT INTO risk_score_history (session_id, risk_score, severity, score_factors, calculated_at)
         VALUES ($1, 90, $2, '{}'::jsonb, NOW() - $3::interval)`,
        [id, severity, age],
      );
    const fresh = await mk('rh-fresh', 'active');
    await risk(fresh, 'high', '2 minutes');
    const old = await mk('rh-old', 'active');
    await risk(old, 'high', `${RECENT_HIGH_RISK_MINUTES + 1} minutes`);
    const medium = await mk('rh-medium', 'active');
    await risk(medium, 'medium', '2 minutes');
    const ended = await mk('rh-ended', 'ended');
    await risk(ended, 'high', '2 minutes');
    // Staff looked and removed the flag one minute ago: the score from before
    // that no longer opens the session; one after it does.
    const unflagged = await mk('rh-unflagged', 'active', `NOW() - interval '1 minute'`);
    await risk(unflagged, 'high', '2 minutes');
    const again = await mk('rh-again', 'active', `NOW() - interval '5 minutes'`);
    await risk(again, 'high', '2 minutes');
    // No risk row at all (its insert is non-fatal), only the crisis event.
    const eventOnly = await mk('rh-event', 'active');
    await q(
      `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method)
       VALUES ($1, 'flagged', 'high', 90, 'system', 'auto')`,
      [eventOnly],
    );
    const quiet = await mk('rh-quiet', 'active');

    const states = await getSessionGateStates([fresh, old, medium, ended, unflagged, again, eventOnly, quiet]);
    const recent = (id: string) => states.get(id)?.recentHighRisk;
    expect(recent(fresh)).toBe(true);
    expect(recent(eventOnly)).toBe(true);
    expect(recent(again)).toBe(true);
    expect(recent(old)).toBe(false);
    expect(recent(medium)).toBe(false);
    expect(recent(ended)).toBe(false);
    expect(recent(unflagged)).toBe(false);
    expect(recent(quiet)).toBe(false);
    expect(states.get(fresh)).toEqual({ status: 'active', crisisFlagged: false, recentHighRisk: true });
  });

  // A2: "last changed by" comes from the audit, not from updated_by.
  it('last config changes: the newest row per key that records a change; a no-change save does not count', async () => {
    const key = `${tag}_switch`;
    const row = (detail: Record<string, unknown>, age: string) =>
      q(
        `INSERT INTO data_access_log (accessed_by, role, action, detail, created_at)
         VALUES ($1, 'researcher', 'config_flag_change', $2::jsonb, NOW() - $3::interval)`,
        [staffId, JSON.stringify({ key, ...detail }), age],
      );
    await row({ old: { enabled: false }, new: { enabled: true }, changed: true, actor_username: 'first' }, '3 hours');
    await row({ old: { enabled: true }, new: { enabled: false }, changed: true, actor_username: 'second' }, '2 hours');
    await row({ old: { enabled: false }, new: { enabled: false }, changed: false, actor_username: 'saver' }, '1 hour');
    // A guarded-flag row has no `changed` field: it is written only for a change.
    await row({ key: `${key}.guarded`, old: false, new: true }, '30 minutes');
    const changes = await getLastConfigChanges();
    expect(changes[key].by).toBe('second');
    expect(new Date(changes[key].at).getTime()).toBeLessThan(Date.now() - 100 * 60_000);
    // No actor_username in the detail: the account that wrote the row.
    expect(changes[`${key}.guarded`].by).toBe(`${tag}_r`);
    expect(changes[`${tag}_never`]).toBeUndefined();
  });

  // A4 / A5: an approval is of text that exists and that the reviewer saw,
  // and stops counting when the text is re-redacted.
  it('an approval is refused for a row with no redacted text or changed text, and a re-redaction makes it stale', async () => {
    const reason = async (id: number) =>
      (await q(`SELECT ${redactionHoldReasonSql('m')} AS r FROM messages m WHERE m.message_id = $1`, [id])).rows[0].r;
    const logged = async (id: number) =>
      Number((await q(`SELECT COUNT(*) AS n FROM redaction_review_log WHERE message_id = $1`, [id])).rows[0].n);
    const insert = async (redacted: string | null) =>
      Number(
        (
          await q(
            `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
             VALUES ($1, 'user', 'text', 'RAW SECRET', $2, '{}'::jsonb) RETURNING message_id`,
            [approvalSessionId, redacted],
          )
        ).rows[0].message_id,
      );

    // Nothing to approve: refused, bound or not, and no log row waits on it.
    const empty = await insert(null);
    expect(await approveRedaction(String(empty), staffId, null)).toBe('not_redacted');
    expect(await recordRedactionApproval(String(empty), staffId)).toBe(false);
    expect(await logged(empty)).toBe(0);
    expect(await approveRedaction('999999999999', staffId, null)).toBe('not_found');

    // The queue's fingerprint is the SHA-256 of the text shown.
    const row = await insert('My friend [NAME] said so');
    const sha = createHash('sha256').update('My friend [NAME] said so', 'utf8').digest('hex');
    const shown = (
      await q(
        `SELECT encode(sha256(convert_to(content_redacted, 'UTF8')), 'hex') AS s FROM messages WHERE message_id = $1`,
        [row],
      )
    ).rows[0].s;
    expect(shown).toBe(sha);

    // The text changed between the page load and the click: not approved.
    await q(`UPDATE messages SET content_redacted = 'My friend Dana said so' WHERE message_id = $1`, [row]);
    expect(await approveRedaction(String(row), staffId, sha)).toBe('text_changed');
    expect(await logged(row)).toBe(0);
    expect(await reason(row)).toBe('leak_check_pending');

    // Approved as shown: verified.
    await q(`UPDATE messages SET content_redacted = 'My friend [NAME] said so' WHERE message_id = $1`, [row]);
    expect(await approveRedaction(String(row), staffId, sha)).toBe('recorded');
    expect(await reason(row)).toBeNull();

    // Re-redacted the way the script does it: the row is emptied (and its
    // verdict with it), the job writes new text with a new redacted_at.
    await q(`UPDATE messages SET metadata = metadata || $2::jsonb WHERE message_id = $1`, [row, JSON.stringify(clean)]);
    await q(RE_REDACT_RESET_SQL, [[row]]);
    const emptied = (await q(`SELECT content_redacted, metadata FROM messages WHERE message_id = $1`, [row])).rows[0];
    expect(emptied.content_redacted).toBeNull();
    expect(emptied.metadata.redaction_check).toBeUndefined();
    expect(await reason(row)).toBe('redaction_pending');
    await q(
      `UPDATE messages SET content_redacted = 'My friend Dana said so',
              metadata = metadata || jsonb_build_object('redacted_at', $2::text) WHERE message_id = $1`,
      [row, new Date(Date.now() + 5_000).toISOString()],
    );
    // The approval is still in the log, and no longer verifies the row.
    expect(await logged(row)).toBe(1);
    expect(await reason(row)).toBe('leak_check_pending');
  });

  it('duty is read from the audit: off by default, on after a start, off after an end, and lapsed when old', async () => {
    expect(await getMonitoringDuty(staffId)).toEqual({ onDuty: false, since: null, expiresAt: null });
    await recordMonitoringDuty(staffId, 'researcher', 'monitoring_duty_start', {});
    const on = await getMonitoringDuty(staffId);
    expect(on.onDuty).toBe(true);
    expect(new Date(on.expiresAt!).getTime() - new Date(on.since!).getTime()).toBe(8 * 3600_000);
    await recordMonitoringDuty(staffId, 'researcher', 'monitoring_duty_end', {});
    expect((await getMonitoringDuty(staffId)).onDuty).toBe(false);
    // A start from nine hours ago has lapsed.
    await q(`DELETE FROM data_access_log WHERE accessed_by = $1`, [staffId]);
    await q(
      `INSERT INTO data_access_log (accessed_by, role, action, created_at)
       VALUES ($1, 'researcher', 'monitoring_duty_start', NOW() - interval '9 hours')`,
      [staffId],
    );
    expect((await getMonitoringDuty(staffId)).onDuty).toBe(false);
    // Another account's declaration is not mine.
    await recordMonitoringDuty(userId, 'researcher', 'monitoring_duty_start', {});
    expect((await getMonitoringDuty(staffId)).onDuty).toBe(false);
    await q(`DELETE FROM data_access_log WHERE accessed_by = $1`, [userId]);
  });

  it('legacy notable moments: listed without text; re-queued through a redactor and the check, then served', async () => {
    const rows = await listLegacyNotableMoments({ sessionId });
    expect(rows.map((r) => r.message_id)).toEqual([ids.legacyNotableMoment]);
    expect(JSON.stringify(rows)).not.toContain('Sarah');

    const redact = vi.fn(async (items: Array<{ id: number; content: string | null }>) => {
      expect(items[0].content).toContain('Sarah');
      return new Map(items.map((i) => [i.id, '[disclosure] [REDACTED: NAME] told me about her brother']));
    });
    const verify = vi.fn(async (_sid: string, items: Array<{ id: number; text: string }>) => {
      for (const i of items) {
        await q(
          `UPDATE messages SET metadata = metadata || jsonb_build_object('redaction_check', $1::jsonb) WHERE message_id = $2`,
          [
            JSON.stringify({
              status: 'checked',
              p_leak: 0.01,
              flagged: false,
              ...CHECK,
              checked_at: new Date().toISOString(),
            }),
            i.id,
          ],
        );
      }
      return { checked: items.length, flagged: 0, errored: 0 };
    });
    const summary = await requeueLegacyNotableMoments(rows, redact, verify);
    expect(summary).toMatchObject({ sessions: 1, redacted: 1, notRedacted: 0, failedSessions: 0, checked: 1 });
    const after = await q(
      `SELECT content, content_redacted, ${redactionHoldReasonSql()} AS reason FROM messages WHERE message_id = $1`,
      [ids.legacyNotableMoment],
    );
    expect(after.rows[0].content_redacted).toBe('[disclosure] [REDACTED: NAME] told me about her brother');
    expect(after.rows[0].content).toContain('Sarah'); // the raw column is not touched
    expect(after.rows[0].reason).toBeNull();
    expect(await listLegacyNotableMoments({ sessionId })).toEqual([]);
  });

  it('a redactor that fails leaves the row exactly as it was', async () => {
    await q(
      `UPDATE messages SET content_redacted = content, metadata = metadata - 'redaction_check' - 'redacted_at' WHERE message_id = $1`,
      [ids.legacyNotableMoment],
    );
    const rows = await listLegacyNotableMoments({ sessionId });
    expect(rows).toHaveLength(1);
    const verify = vi.fn();
    const summary = await requeueLegacyNotableMoments(
      rows,
      async () => {
        throw new Error('404 model not found');
      },
      verify,
    );
    expect(summary).toMatchObject({ redacted: 0, failedSessions: 1 });
    expect(verify).not.toHaveBeenCalled();
    expect(await listLegacyNotableMoments({ sessionId })).toHaveLength(1);
  });
});
