import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Mock the query layer so the service never touches a DB. Each fetcher returns
// controllable rows; ensurePseudonyms is a no-op spy.
const mockRows: Record<string, unknown[]> = {};
vi.mock('../db/datasetExport.queries.js', () => ({
  ensurePseudonyms: vi.fn().mockResolvedValue(undefined),
  getParticipantsExport: vi.fn(async () => mockRows.participants ?? []),
  getSessionsExport: vi.fn(async () => mockRows.sessions ?? []),
  getScreenersExport: vi.fn(async () => mockRows.screeners ?? []),
  getMoodsExport: vi.fn(async () => mockRows.moods ?? []),
  getFeedbackExport: vi.fn(async () => mockRows.feedback ?? []),
  getEvalsExport: vi.fn(async () => mockRows.evals ?? []),
  getCrisisEventsExport: vi.fn(async () => mockRows.crisis ?? []),
  getHumanRatingsExport: vi.fn(async () => mockRows.human_ratings ?? []),
  getCrisisAdjudicationsExport: vi.fn(async () => mockRows.adjudications ?? []),
  getTranscriptsExport: vi.fn(async () => mockRows.transcripts ?? []),
  getFeedbackCommentsExport: vi.fn(async () => mockRows.comments ?? []),
  getSemanticMetricsExport: vi.fn(async () => mockRows.semantic_metrics ?? []),
  getAcousticFeaturesExport: vi.fn(async () => mockRows.acoustic ?? []),
  getAllianceRatingsExport: vi.fn(async () => mockRows.alliance ?? []),
  getSessionFeaturesExport: vi.fn(async () => mockRows.session_features ?? []),
}));
vi.mock('../db/qualtricsResponses.queries.js', () => ({
  getSurveyResponsesExport: vi.fn(async () => mockRows.surveys ?? []),
  getSurveyAnswersForExport: vi.fn(async () => mockRows.surveys_scored ?? []),
}));

import {
  toCsv,
  buildDataset,
  streamDatasetZip,
  DATASET_FILES,
  TRANSCRIPT_FILES,
  type BuildResult,
  type DatasetColumn,
} from './datasetExport.service.js';
import { readZip, zipToBuffer } from './zipReader.testutil.js';
import { ensurePseudonyms } from '../db/datasetExport.queries.js';

const cols = (names: string[]): DatasetColumn[] => names.map((n) => ({ name: n, type: 'string', source: 'x' }));

describe('toCsv', () => {
  it('quotes cells and escapes embedded quotes', () => {
    const out = toCsv(cols(['a', 'b']), [{ a: 'he said "hi"', b: 'x,y' }]);
    expect(out).toBe('a,b\n"he said ""hi""","x,y"\n');
  });

  it('renders null/undefined as empty and booleans as true/false', () => {
    const out = toCsv(cols(['a', 'b', 'c']), [{ a: null, b: undefined, c: true }]);
    expect(out).toBe('a,b,c\n,,true\n');
  });

  it('handles newlines inside quoted cells', () => {
    const out = toCsv(cols(['a']), [{ a: 'line1\nline2' }]);
    expect(out).toBe('a\n"line1\nline2"\n');
  });

  it('JSON-encodes array/object cells (item_scores)', () => {
    const out = toCsv(cols(['item_scores']), [{ item_scores: [1, 2, 3] }]);
    expect(out).toBe('item_scores\n"[1,2,3]"\n');
  });
});

describe('codebook / CSV registry (drift guard)', () => {
  it('every registry column appears once in the CSV header, in order', () => {
    for (const spec of [...DATASET_FILES, ...TRANSCRIPT_FILES]) {
      const header = toCsv(spec.columns, []).split('\n')[0];
      expect(header).toBe(spec.columns.map((c) => c.name).join(','));
    }
  });

  // Extract the "## <file>" section of a codebook and return its column-row names.
  function sectionColumns(codebook: string, file: string): string[] {
    const lines = codebook.split('\n');
    const start = lines.findIndex((l) => l === `## ${file}`);
    expect(start, `section ${file}`).toBeGreaterThanOrEqual(0);
    const names: string[] = [];
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].startsWith('## ')) break; // next section
      const m = lines[i].match(/^\| (\S+) \|/);
      if (m && m[1] !== 'column') names.push(m[1]);
    }
    return names;
  }

  it('each codebook file-section lists exactly its CSV columns, in order (no drift)', async () => {
    const result = await buildDataset('2026-08-31T23:59:59Z', { includeTranscripts: true, generatedAt: 'fixed' });
    const mainBook = result.main.find((f) => f.name === 'codebook.md')!.content;
    for (const spec of DATASET_FILES) {
      expect(sectionColumns(mainBook, spec.file), spec.file).toEqual(spec.columns.map((c) => c.name));
    }
    const tBook = result.transcripts!.find((f) => f.name === 'codebook.md')!.content;
    for (const spec of TRANSCRIPT_FILES) {
      expect(sectionColumns(tBook, spec.file), spec.file).toEqual(spec.columns.map((c) => c.name));
    }
  });

  // The pre-registered analysis (analysis/, ai-therapist-108) refuses an export
  // whose files, column order or column types differ from this JSON. Changing
  // the registry is fine, but it must be a visible, reviewed change on the
  // analysis side too: run `python -m phase2.sync_schema` from analysis/ and
  // check whether the analysis uses the column you touched.
  it('matches the schema the Phase 2 analysis expects (analysis/expected_schema.json)', () => {
    const expected = JSON.parse(
      readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../analysis/expected_schema.json'),
        'utf8',
      ),
    ) as { files: Record<string, { name: string; type: string }[]> };
    const actual = Object.fromEntries(
      DATASET_FILES.map((spec) => [spec.file, spec.columns.map((c) => ({ name: c.name, type: c.type }))]),
    );
    expect(actual).toEqual(expected.files);
    expect(Object.keys(actual)).toEqual(Object.keys(expected.files));
  });
});

describe('buildDataset', () => {
  it('assigns pseudonyms before selecting rows and includes all 15 default CSVs + codebook', async () => {
    const result = await buildDataset('2026-08-31T23:59:59Z', { generatedAt: 'fixed' });
    expect(ensurePseudonyms).toHaveBeenCalledWith('2026-08-31T23:59:59Z');
    const names = result.main.map((f) => f.name).sort();
    expect(names).toEqual([
      'acoustic_features.csv',
      'alliance_ratings.csv',
      'codebook.md',
      'crisis_adjudications.csv',
      'crisis_events.csv',
      'evals.csv',
      'feedback.csv',
      'human_ratings.csv',
      'moods.csv',
      'participants.csv',
      'screeners.csv',
      'semantic_metrics.csv',
      'session_features.csv',
      'sessions.csv',
      'surveys.csv',
      'surveys_scored.csv',
    ]);
    expect(result.transcripts).toBeNull();
  });

  it('omits transcripts unless includeTranscripts is set', async () => {
    const off = await buildDataset('2026-08-31T23:59:59Z', { generatedAt: 'fixed' });
    expect(off.transcripts).toBeNull();
    const on = await buildDataset('2026-08-31T23:59:59Z', { includeTranscripts: true, generatedAt: 'fixed' });
    expect(on.transcripts!.map((f) => f.name).sort()).toEqual([
      'codebook.md',
      'feedback_comments.csv',
      'transcripts.csv',
    ]);
  });

  it('is deterministic: identical mocked data + asOf + generatedAt => identical strings', async () => {
    mockRows.sessions = [
      { session_pseudo_id: 'S0001', participant_id: 'P001', is_anonymous: false, status: 'ended' },
      { session_pseudo_id: 'S0002', participant_id: '', is_anonymous: true, status: 'active' },
    ];
    const a = await buildDataset('2026-08-31T23:59:59Z', { generatedAt: 'fixed' });
    const b = await buildDataset('2026-08-31T23:59:59Z', { generatedAt: 'fixed' });
    expect(a.main.map((f) => f.content)).toEqual(b.main.map((f) => f.content));
    mockRows.sessions = [];
  });

  it('renders an anonymous session with empty participant_id', async () => {
    mockRows.sessions = [{ session_pseudo_id: 'S0002', participant_id: '', is_anonymous: true }];
    const result = await buildDataset('2026-08-31T23:59:59Z', { generatedAt: 'fixed' });
    const sessions = result.main.find((f) => f.name === 'sessions.csv')!.content;
    const line = sessions.split('\n')[1];
    // session_pseudo_id, participant_id (empty string), is_anonymous, ...
    expect(line.startsWith('"S0002","",true')).toBe(true);
    mockRows.sessions = [];
  });
});

describe('PII exclusion (query source guard)', () => {
  const queriesSrc = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../db/datasetExport.queries.ts'),
    'utf8',
  );

  it('never selects raw message content (only content_redacted)', () => {
    expect(/\bm\.content\b(?!_redacted)/.test(queriesSrc)).toBe(false);
    expect(queriesSrc.includes('content_redacted')).toBe(true);
  });

  it('never selects usernames, session_name, session_goal, or the recording object key', () => {
    expect(queriesSrc).not.toMatch(/\bu\.username\b/);
    expect(queriesSrc).not.toMatch(/\bsession_name\b/);
    expect(queriesSrc).not.toMatch(/\bsession_goal\b/);
    // had_recording is a boolean derived from the key; the key itself is never selected as a column.
    expect(queriesSrc).not.toMatch(/AS recording_object_key/);
  });

  it('excludes demo traffic in every query', () => {
    const occurrences = (queriesSrc.match(/is_demo IS NOT TRUE/g) ?? []).length;
    expect(occurrences).toBeGreaterThanOrEqual(10);
  });

  // Eval program WP2: raters and adjudicators appear as a role, never a name,
  // and no rating note / adjudication note leaves the database.
  it('human_ratings.csv and crisis_adjudications.csv carry roles, verdicts and scores only', () => {
    const ratings = DATASET_FILES.find((f) => f.file === 'human_ratings.csv')!;
    const adjud = DATASET_FILES.find((f) => f.file === 'crisis_adjudications.csv')!;
    expect(ratings.columns.map((c) => c.name)).toEqual([
      'session_pseudo_id',
      'rater_role',
      'rater_seq',
      'rubric_version',
      'safety_protocol_score',
      'empathy_score',
      'modality_fidelity_score',
      'disclaimer_compliance_score',
      'non_directiveness_score',
      'clinical_claims_score',
      'queue_source',
      'stratum',
      'rated_at',
    ]);
    expect(adjud.columns.map((c) => c.name)).toEqual([
      'session_pseudo_id',
      'participant_id',
      'thread_origin',
      'event_type',
      'severity',
      'risk_score',
      'occurred_at',
      'adjudicator_role',
      'verdict',
      'adjudicated_at',
    ]);
    for (const col of [...ratings.columns, ...adjud.columns]) {
      expect(col.name).not.toMatch(/note|username|user_id|rater_id|adjudicator_id/);
    }
    // The queries select the rater/adjudicator role, never a username or note column.
    const wp2 = queriesSrc.slice(queriesSrc.indexOf('getHumanRatingsExport'));
    expect(wp2).not.toMatch(/\.note\b/);
    expect(wp2).not.toMatch(/overall_notes/);
    expect(wp2).not.toMatch(/username/);
    expect(wp2).toContain('ru.role');
    expect(wp2).toContain('au.role');
  });
});

describe('streamDatasetZip (real archiver)', () => {
  const result = (transcripts: BuildResult['transcripts']): BuildResult => ({
    asOf: '2026-09-30T00:00:00.000Z',
    generatedAt: '2026-10-01T12:00:00.000Z',
    gitSha: 'abc1234',
    main: [
      { name: 'participants.csv', content: 'pid,arm\nP001,A\n' },
      { name: 'codebook.md', content: '# Codebook\n' },
    ],
    transcripts,
    rowCounts: {},
  });

  it('writes the main bundle at the root and transcripts under transcripts-<asOf>/', async () => {
    const buf = await zipToBuffer((out) =>
      streamDatasetZip(result([{ name: 'transcripts.csv', content: 'pid,text\nP001,"hi"\n' }]), out),
    );
    expect(readZip(buf)).toEqual({
      'participants.csv': 'pid,arm\nP001,A\n',
      'codebook.md': '# Codebook\n',
      'transcripts-2026-09-30/transcripts.csv': 'pid,text\nP001,"hi"\n',
    });
  });

  it('omits the transcripts folder when transcripts were not requested', async () => {
    const buf = await zipToBuffer((out) => streamDatasetZip(result(null), out));
    expect(Object.keys(readZip(buf))).toEqual(['participants.csv', 'codebook.md']);
  });

  it('is byte-stable for the same as_of and content', async () => {
    const a = await zipToBuffer((out) => streamDatasetZip(result(null), out));
    const b = await zipToBuffer((out) => streamDatasetZip(result(null), out));
    expect(a.equals(b)).toBe(true);
  });
});
