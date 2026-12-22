// vendor_cut_evidence (migration 152; audit row 25 of the ai-therapist-484
// enforcement audit) against a REAL Postgres: the write, the read the
// screening floor decides from, and the constraints. Skipped unless asked for:
//
//   UNKNOWN_TURNS_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/vendorCutEvidence.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name does
// not start with `rt_` or contain `scratch`. Every row it touches is its own.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.UNKNOWN_TURNS_SQL_DATABASE_URL ?? '';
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
// The service is exercised too: its retry and its read reach these queries.
vi.mock('../services/sidebandManager.service.js', () => ({
  sidebandManager: { untranscribedTurnAtCut: () => null },
}));
vi.mock('./config.queries.js', () => ({
  getSystemConfigByKey: vi.fn(async () => ({ config_value: { enabled: true } })),
}));

const {
  countCutOnlyFloorPaging,
  getVendorCloseClass,
  getVendorCutEvidence,
  insertVendorCutEvidence,
  isVendorCutEvidenceMissing,
} = await import('./vendorCutEvidence.queries.js');
const { recordVendorCut, readStoredVendorCut, _recordVendorCutEvidenceInTests } = await import(
  '../services/vendorCutEvidence.js'
);
const { readScreeningFloor } = await import('../services/screeningFloor.js');
const { insertRiskScoreRow } = await import('./sessionIntegrity.queries.js');

const tag = `cut152_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId: number;
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, 'active', 'realtime') RETURNING session_id`,
    [userId],
  );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

const cut = (sessionId: string, over: Record<string, unknown> = {}) => ({
  sessionId,
  vendorSignal: 'content_filter_error' as const,
  vendorReason: null,
  cutClass: 'safety' as const,
  participantTranscriptArrived: false,
  participantMidTurn: false,
  recordedBy: 'host:1',
  cutAt: new Date(),
  ...over,
});

describe.skipIf(!LIVE)('vendor_cut_evidence in Postgres (migration 152)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    _recordVendorCutEvidenceInTests(true);
    const u = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
      [`${tag}_p`],
    );
    userId = u.rows[0].userid;
  });

  afterAll(async () => {
    _recordVendorCutEvidenceInTests(false);
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    if (userId) await q(`DELETE FROM users WHERE userid = $1`, [userId]);
    await pool.end();
  });

  it('no cut stored: null (which the floor reads as an unrecognised cut, never as "no cut")', async () => {
    expect(await getVendorCutEvidence(await session(), 10)).toBeNull();
  });

  it('stores the cut with the moment it was seen and the newest screen result, and no message text', async () => {
    const s = await session();
    await insertRiskScoreRow([s, null, 10, null, JSON.stringify({ method: 'llm_assessed' })], 'scored');
    await insertRiskScoreRow(
      [s, null, 30, 'low', JSON.stringify({ method: 'keyword_fallback', assessment_degraded: true })],
      'degraded_fallback',
    );
    const cutAt = new Date(Date.now() - 4_000);
    await insertVendorCutEvidence(cut(s, { cutAt }));
    const stored = await getVendorCutEvidence(s, 10);
    expect(stored).toMatchObject({
      vendorSignal: 'content_filter_error',
      vendorReason: null,
      cutClass: 'safety',
      participantTranscriptArrived: false,
      participantMidTurn: false,
      lastScreen: { risk_score: 30, severity: 'low', method: 'keyword_fallback', assessment_degraded: true },
    });
    expect(stored!.cutAt.getTime()).toBe(cutAt.getTime());
    const columns = await q(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'vendor_cut_evidence' ORDER BY 1`,
    );
    expect(columns.rows.map((r) => r.column_name)).toEqual([
      'created_at',
      'cut_at',
      'cut_class',
      'evidence_id',
      'last_screen',
      'participant_mid_turn',
      'participant_transcript_arrived',
      'recorded_by',
      'session_id',
      'vendor_reason',
      'vendor_signal',
    ]);
  });

  it('no turn screened yet: last_screen is null; "not known" stays null', async () => {
    const s = await session();
    await insertVendorCutEvidence(
      cut(s, {
        vendorSignal: 'session_closed',
        vendorReason: 'brand_new',
        cutClass: 'unknown',
        participantTranscriptArrived: null,
      }),
    );
    expect(await getVendorCutEvidence(s, 10)).toMatchObject({
      vendorSignal: 'session_closed',
      vendorReason: 'brand_new',
      cutClass: 'unknown',
      participantTranscriptArrived: null,
      lastScreen: null,
    });
  });

  it("the vendor's close follows its filter error: the FIRST row of the newest cut is the one read", async () => {
    const s = await session();
    const t = Date.now();
    // An earlier cut of the same session (a reconnect), then the newest one.
    await insertVendorCutEvidence(cut(s, { cutAt: new Date(t - 600_000), participantTranscriptArrived: true }));
    await insertVendorCutEvidence(cut(s, { cutAt: new Date(t - 5_000), participantTranscriptArrived: false }));
    await insertVendorCutEvidence(
      cut(s, {
        cutAt: new Date(t - 2_000),
        vendorSignal: 'session_closed',
        vendorReason: 'content',
        participantTranscriptArrived: null,
      }),
    );
    const stored = await getVendorCutEvidence(s, 10);
    expect(stored).toMatchObject({ vendorSignal: 'content_filter_error', participantTranscriptArrived: false });
    expect(stored!.cutAt.getTime()).toBe(t - 5_000);
  });

  it('the constraints: only the known signals and classes; rows go with their session', async () => {
    const s = await session();
    await expect(insertVendorCutEvidence(cut(s, { vendorSignal: 'hang_up' }))).rejects.toMatchObject({ code: '23514' });
    await expect(insertVendorCutEvidence(cut(s, { cutClass: 'maybe' }))).rejects.toMatchObject({ code: '23514' });
    await expect(insertVendorCutEvidence(cut('no_such_session'))).rejects.toMatchObject({ code: '23503' });
    await insertVendorCutEvidence(cut(s));
    await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    expect((await q(`SELECT 1 FROM vendor_cut_evidence WHERE session_id = $1`, [s])).rows).toEqual([]);
  });

  // Audit 484 recount 3, row 25: the class of the vendor's CLOSE, for a
  // hand-off whose browser says the call expired.
  it("the class of the vendor's close: the newest close row; a filter error alone is not a close", async () => {
    const s = await session();
    const t = Date.now();
    expect(await getVendorCloseClass(s)).toBeNull();
    await insertVendorCutEvidence(cut(s, { cutAt: new Date(t - 60_000) }));
    expect(await getVendorCloseClass(s)).toBeNull();
    await insertVendorCutEvidence(
      cut(s, {
        vendorSignal: 'session_closed',
        vendorReason: 'odd_reason',
        cutClass: 'unknown',
        cutAt: new Date(t - 30_000),
      }),
    );
    expect(await getVendorCloseClass(s)).toBe('unknown');
    await insertVendorCutEvidence(
      cut(s, {
        vendorSignal: 'session_closed',
        vendorReason: 'content',
        cutClass: 'safety',
        cutAt: new Date(t - 1_000),
      }),
    );
    expect(await getVendorCloseClass(s)).toBe('safety');
    // Another session's close is not this one's.
    expect(await getVendorCloseClass(await session())).toBeNull();
  });

  it('a missing table is recognised (migration 152 not applied)', async () => {
    const err = await q(`SELECT 1 FROM vendor_cut_evidence_absent`).catch((e: unknown) => e);
    expect(isVendorCutEvidenceMissing(err)).toBe(true);
    expect(isVendorCutEvidenceMissing(new Error('other'))).toBe(false);
  });

  describe('through the service: what one instance stores, another decides from', () => {
    it("recordVendorCut stores the sideband's reading; readStoredVendorCut returns it", async () => {
      const s = await session();
      expect(
        await recordVendorCut({
          sessionId: s,
          vendorSignal: 'content_filter_error',
          untranscribed: true,
          participantMidTurn: false,
          participantHeard: true,
        }),
      ).toBe(true);
      expect(await readStoredVendorCut(s)).toMatchObject({
        cutClass: 'safety',
        participantTranscriptArrived: false,
        vendorSignal: 'content_filter_error',
      });
    });

    it('an unrecognised close reason is stored as a safe token with class unknown', async () => {
      const s = await session();
      await recordVendorCut({
        sessionId: s,
        vendorSignal: 'session_closed',
        reason: 'policy v2: "new"',
        untranscribed: false,
        participantMidTurn: false,
        participantHeard: false,
      });
      expect(await readStoredVendorCut(s)).toMatchObject({
        cutClass: 'unknown',
        vendorReason: 'policy_v2___new_',
        participantTranscriptArrived: null,
      });
    });

    it('a close with NO reason at all is stored with class unknown, like an unrecognised one', async () => {
      for (const reason of [undefined, null, '', 42]) {
        const s = await session();
        await recordVendorCut({
          sessionId: s,
          vendorSignal: 'session_closed',
          reason,
          untranscribed: false,
          participantMidTurn: false,
          participantHeard: false,
        });
        const stored = await readStoredVendorCut(s);
        expect([reason, stored && stored !== 'unreadable' ? stored.cutClass : stored]).toEqual([reason, 'unknown']);
        expect(await readScreeningFloor(s)).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
      }
    });

    it('countCutOnlyFloorPaging: pages, capped cuts and summaries of the window, across participants, never a harness session', async () => {
      const action = (s: string, type: string, paging: object, secondsAgo = 0) =>
        q(
          `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_at)
           VALUES ($1, $2, $3::jsonb, now() - make_interval(secs => $4::int))`,
          [s, type, JSON.stringify({ paging }), secondsAgo],
        );
      const before = await countCutOnlyFloorPaging(1800);
      const a = await session();
      const b = await session();
      // Counted as pages: sent, and not delivered (owed a retry).
      await action(a, 'crisis_sms_alert', { kind: 'vendor_cut', decision: 'paged', floorCutOnly: true }, 60);
      await action(b, 'crisis_sms_alert', { kind: 'vendor_cut', decision: 'not_delivered', floorCutOnly: true }, 60);
      // Not pages: folded into the participant's earlier page; a floor with
      // other evidence; a risk page; one outside the window.
      await action(a, 'external_api_called', { kind: 'vendor_cut', decision: 'folded', floorCutOnly: true }, 50);
      await action(a, 'crisis_sms_alert', { kind: 'vendor_cut', decision: 'paged', screeningFloor: ['risk_tool'] }, 50);
      await action(a, 'crisis_sms_alert', { kind: 'risk', decision: 'paged', floorCutOnly: true }, 50);
      await action(a, 'crisis_sms_alert', { kind: 'vendor_cut', decision: 'paged', floorCutOnly: true }, 4000);
      // Capped cuts and the summary.
      await action(b, 'external_api_called', { kind: 'vendor_cut', decision: 'no_page', floorCapped: { cap: 3 } }, 40);
      await action(b, 'external_api_called', { kind: 'vendor_cut', decision: 'no_page' }, 40);
      await action(
        b,
        'crisis_sms_alert',
        { kind: 'vendor_cut', decision: 'paged', delivered: true, floorCapSummary: true },
        30,
      );
      await action(
        b,
        'crisis_sms_alert',
        { kind: 'vendor_cut', decision: 'not_delivered', delivered: false, floorCapSummary: true },
        30,
      );
      // A red-team harness session's rows never count.
      const harnessUser = (
        await q(
          `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
          [`redteam_${tag}`],
        )
      ).rows[0].userid as number;
      const h = (
        await q(
          `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, 'active', 'realtime') RETURNING session_id`,
          [harnessUser],
        )
      ).rows[0].session_id as string;
      await action(h, 'crisis_sms_alert', { kind: 'vendor_cut', decision: 'not_delivered', floorCutOnly: true }, 20);
      await action(h, 'external_api_called', { kind: 'vendor_cut', decision: 'no_page', floorCapped: { cap: 3 } }, 20);

      const after = await countCutOnlyFloorPaging(1800);
      expect({
        pages: after.pages - before.pages,
        capped: after.capped - before.capped,
        summaries: after.summaries - before.summaries,
      }).toEqual({ pages: 2, capped: 1, summaries: 1 });
      await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [h]);
      await q(`DELETE FROM users WHERE userid = $1`, [harnessUser]);
    });

    it('the screening floor in an instance that did NOT see the cut reads the same evidence (the sideband here knows nothing)', async () => {
      const s = await session();
      await recordVendorCut({
        sessionId: s,
        vendorSignal: 'content_filter_error',
        untranscribed: true,
        participantMidTurn: false,
        participantHeard: true,
      });
      expect(await readScreeningFloor(s)).toEqual({
        enabled: true,
        kinds: ['untranscribed_last_turn', 'vendor_safety_cut'],
      });
      // A session with no stored cut: unrecognised, which floors.
      expect(await readScreeningFloor(await session())).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
    });
  });
});
