// The research dataset's opt-in transcript files under the researcher
// redaction gate (harness PRD R3). Without verifiedOnly the build is exactly
// what it was (same files, columns, codebook, fetcher arguments); with it the
// two files come from the gated registry and the codebook says so.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const q = vi.hoisted(() => {
  const empty = () => vi.fn(async () => [] as Array<Record<string, unknown>>);
  return {
    ensurePseudonyms: vi.fn(async () => undefined),
    getParticipantsExport: empty(),
    getSessionsExport: empty(),
    getScreenersExport: empty(),
    getMoodsExport: empty(),
    getFeedbackExport: empty(),
    getEvalsExport: empty(),
    getCrisisEventsExport: empty(),
    getHumanRatingsExport: empty(),
    getCrisisAdjudicationsExport: empty(),
    getTranscriptsExport: vi.fn(),
    getFeedbackCommentsExport: vi.fn(),
    getSemanticMetricsExport: empty(),
    getAcousticFeaturesExport: empty(),
    getAllianceRatingsExport: empty(),
    getSessionFeaturesExport: empty(),
  };
});
vi.mock('../db/datasetExport.queries.js', () => q);
vi.mock('../db/sessionConfigRecords.queries.js', () => ({
  getSessionConfigExportRows: vi.fn(async () => ({ available: true, rows: [] })),
  getPromptVersionsExportRows: vi.fn(async () => []),
}));
vi.mock('../db/qualtricsResponses.queries.js', () => ({
  getSurveyResponsesExport: vi.fn(async () => []),
  getSurveyAnswersForExport: vi.fn(async () => []),
}));

import { buildDataset, GATED_TRANSCRIPT_FILES, TRANSCRIPT_FILES } from './datasetExport.service.js';
import { REDACTION_HOLD_REASONS } from '../../shared/researcherRedactionGate.js';

const AS_OF = '2026-08-31T23:59:59Z';
const LEGACY_TURN = {
  session_pseudo_id: 'S1',
  turn_index: 1,
  role: 'user',
  message_type: 'text',
  content_redacted: 'never checked',
  redaction_pending: false,
  unverified_speech: false,
  created_at: 't',
};
const file = (r: { transcripts: Array<{ name: string; content: string }> | null }, name: string) =>
  r.transcripts!.find((f) => f.name === name)!.content;

beforeEach(() => {
  vi.clearAllMocks();
  q.getTranscriptsExport.mockImplementation(async (_asOf: string, opts?: { verifiedOnly?: boolean }) =>
    opts?.verifiedOnly
      ? [{ ...LEGACY_TURN, content_redacted: '', redaction_hold: 'leak_check_pending' }]
      : [LEGACY_TURN],
  );
  q.getFeedbackCommentsExport.mockImplementation(async (_asOf: string, opts?: { verifiedOnly?: boolean }) =>
    opts?.verifiedOnly
      ? [
          {
            participant_id: 'P1',
            session_pseudo_id: 'S1',
            comments: '',
            comments_withheld: 'raw_derived_not_redacted',
            submitted_at: 't',
          },
        ]
      : [{ participant_id: 'P1', session_pseudo_id: 'S1', comments: 'I am Sarah', submitted_at: 't' }],
  );
});

describe('without verifiedOnly the build is what it was', () => {
  it('omitted, false and undefined all give the same bytes, and the fetchers get one argument', async () => {
    const base = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed' });
    expect(q.getTranscriptsExport.mock.calls).toEqual([[AS_OF]]);
    expect(q.getFeedbackCommentsExport.mock.calls).toEqual([[AS_OF]]);
    for (const verifiedOnly of [false, undefined]) {
      const again = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed', verifiedOnly });
      expect(again.transcripts).toEqual(base.transcripts);
      expect(again.main).toEqual(base.main);
    }
    const transcripts = file(base, 'transcripts.csv');
    expect(transcripts.split('\n')[0]).toBe(TRANSCRIPT_FILES[0].columns.map((c) => c.name).join(','));
    expect(transcripts).not.toContain('redaction_hold');
    expect(transcripts).toContain('never checked');
    expect(file(base, 'feedback_comments.csv')).toContain('I am Sarah');
    const codebook = file(base, 'codebook.md');
    expect(codebook).toContain('## Sensitivity warning');
    expect(codebook).not.toContain('redaction_hold');
    expect(codebook).not.toContain('Redaction gate');
  });

  it('the ungated registry has no gate column', () => {
    const names = TRANSCRIPT_FILES.flatMap((f) => f.columns.map((c) => c.name));
    expect(names).not.toContain('redaction_hold');
    expect(names).not.toContain('comments_withheld');
  });
});

describe('with verifiedOnly', () => {
  it('the main bundle is unchanged (it carries no transcript text)', async () => {
    const off = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed' });
    const on = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed', verifiedOnly: true });
    expect(on.main).toEqual(off.main);
  });

  it('transcripts.csv has the marker column and no unverified text', async () => {
    const on = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed', verifiedOnly: true });
    expect(q.getTranscriptsExport.mock.calls).toEqual([[AS_OF, { verifiedOnly: true }]]);
    const lines = file(on, 'transcripts.csv').split('\n');
    expect(lines[0]).toBe(
      'session_pseudo_id,turn_index,role,message_type,content_redacted,redaction_pending,redaction_hold,unverified_speech,created_at',
    );
    expect(lines[1]).toBe('"S1","1","user","text","",false,"leak_check_pending",false,"t"');
  });

  it('feedback_comments.csv carries the marker and no comment text', async () => {
    const on = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed', verifiedOnly: true });
    expect(q.getFeedbackCommentsExport.mock.calls).toEqual([[AS_OF, { verifiedOnly: true }]]);
    const csv = file(on, 'feedback_comments.csv');
    expect(csv.split('\n')[0]).toBe('participant_id,session_pseudo_id,comments,comments_withheld,submitted_at');
    expect(csv).toContain('"raw_derived_not_redacted"');
    expect(csv).not.toContain('Sarah');
  });

  it('the codebook documents both marker columns and every reason', async () => {
    const on = await buildDataset(AS_OF, { includeTranscripts: true, generatedAt: 'fixed', verifiedOnly: true });
    const codebook = file(on, 'codebook.md');
    expect(codebook).toContain('## Redaction gate');
    expect(codebook).not.toContain('## Sensitivity warning');
    expect(codebook).toContain('redaction_hold');
    expect(codebook).toContain('comments_withheld');
    for (const reason of REDACTION_HOLD_REASONS) expect(codebook).toContain(reason);
  });

  it('the gated registry is the ungated one plus the marker columns: no column is lost', () => {
    for (const [i, gated] of GATED_TRANSCRIPT_FILES.entries()) {
      const before = TRANSCRIPT_FILES[i];
      expect(gated.file).toBe(before.file);
      const added = i === 0 ? 'redaction_hold' : 'comments_withheld';
      expect(gated.columns.map((c) => c.name).filter((n) => n !== added)).toEqual(before.columns.map((c) => c.name));
    }
  });
});
