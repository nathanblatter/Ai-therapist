// The message exports under the researcher redaction gate (harness PRD R3).
// Switch off: the queries are called with the arguments they always had and
// the CSV has the columns it always had. Switch on: a researcher's export is
// verified-only and carries the pending marker as its own column; a
// therapist's raw single-session export is untouched.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  getFullExport: vi.fn(),
  getMetadataExport: vi.fn(),
  getAnonymizedExport: vi.fn(),
  getAggregatedExport: vi.fn(),
  isAssigned: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getOrganizationIdForUser: vi.fn().mockResolvedValue(1),
  getIrbStudyOrgId: vi.fn().mockResolvedValue(1),
  logDataAccess: vi.fn().mockResolvedValue(undefined),
  getSystemConfigByKey: vi.fn(),
}));
vi.mock('../../db/index.js', () => mocks);

const dataset = vi.hoisted(() => ({
  buildDataset: vi.fn(),
  streamDatasetZip: vi.fn(async (_r: unknown, res: { end: () => void }) => res.end()),
}));
vi.mock('../../services/datasetExport.service.js', () => dataset);

import exportRoutes from './export.routes.js';

function appAs(role: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: 1, userRole: role, username: 't' };
    next();
  });
  app.use(exportRoutes());
  return app;
}

const GATE_ON = { config_value: { enabled: true } };
const FILTERS = { sessionId: null, startDate: null, endDate: null, crisisOnly: false };
const LEGACY_ROW = {
  id: 1,
  session_id: 's1',
  session_name: 'n',
  username: 'u',
  role: 'user',
  message_type: 'text',
  message: 'never checked text',
  extras: null,
  created_at: 't',
};
const GATED_ROWS = [
  { ...LEGACY_ROW, message: null, redaction_hold: 'leak_check_pending' },
  { ...LEGACY_ROW, id: 2, message: 'verified text', redaction_hold: null },
];
const LEGACY_HEADER = 'id,session_id,session_name,username,role,message_type,message,extras,created_at';
const GATED_HEADER = 'id,session_id,session_name,username,role,message_type,message,redaction_hold,extras,created_at';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSystemConfigByKey.mockResolvedValue(null);
  const byOpts = async (_f: unknown, _c: unknown, _o: unknown, opts?: { verifiedOnly?: boolean }) =>
    opts?.verifiedOnly ? GATED_ROWS : [LEGACY_ROW];
  mocks.getFullExport.mockImplementation(byOpts);
  mocks.getAnonymizedExport.mockImplementation(byOpts);
  mocks.getMetadataExport.mockResolvedValue([]);
  mocks.getAggregatedExport.mockResolvedValue([]);
  mocks.getSessionAccessInfo.mockResolvedValue({ user_id: 42 });
  mocks.isAssigned.mockResolvedValue(true);
  dataset.buildDataset.mockResolvedValue({ asOf: 'x', main: [], transcripts: null });
});

describe('switch off: the exports are what they were', () => {
  it.each([
    ['full', mocks.getFullExport],
    ['anonymized', mocks.getAnonymizedExport],
  ])('%s: three-argument query, legacy CSV columns, legacy audit detail', async (type, query) => {
    const res = await request(appAs('researcher')).get(`/admin/api/export?exportType=${type}&format=csv`);
    expect(res.status).toBe(200);
    expect(query.mock.calls).toEqual([[FILTERS, 'content_redacted', 1]]);
    expect(res.text.split('\n')[0]).toBe(LEGACY_HEADER);
    expect(res.text).toContain('never checked text');
    expect(res.text).not.toContain('redaction_hold');
    expect(mocks.logDataAccess.mock.calls[0][0].detail).toEqual({
      exportType: type,
      format: 'csv',
      contentColumn: 'content_redacted',
      startDate: null,
      endDate: null,
      crisisOnly: false,
      rowCount: 1,
    });
  });

  it('JSON: the rows exactly as the query returned them', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/export?exportType=full&format=json');
    expect(res.body).toEqual([LEGACY_ROW]);
  });

  it('dataset export: buildDataset gets the options it always got, plus the caller organisation', async () => {
    await request(appAs('researcher')).get(
      '/admin/api/export/dataset?asOf=2026-08-31T23:59:59Z&includeTranscripts=true',
    );
    expect(dataset.buildDataset.mock.calls).toEqual([['2026-08-31T23:59:59Z', { includeTranscripts: true, orgId: 1 }]]);
    expect(mocks.logDataAccess.mock.calls[0][0].detail).toEqual({
      asOf: '2026-08-31T23:59:59Z',
      includeTranscripts: true,
      orgId: 1,
    });
  });

  it('a switch that cannot be read is off', async () => {
    mocks.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).get('/admin/api/export?exportType=full&format=csv');
    expect(mocks.getFullExport.mock.calls).toEqual([[FILTERS, 'content_redacted', 1]]);
    expect(res.text.split('\n')[0]).toBe(LEGACY_HEADER);
  });
});

describe('switch on', () => {
  beforeEach(() => mocks.getSystemConfigByKey.mockResolvedValue(GATE_ON));

  it.each([
    ['full', mocks.getFullExport],
    ['anonymized', mocks.getAnonymizedExport],
  ])('%s CSV: verified-only, with the marker column after the text it stands in for', async (type, query) => {
    const res = await request(appAs('researcher')).get(`/admin/api/export?exportType=${type}&format=csv`);
    expect(query.mock.calls).toEqual([[FILTERS, 'content_redacted', 1, { verifiedOnly: true }]]);
    const lines = res.text.split('\n');
    expect(lines[0]).toBe(GATED_HEADER);
    expect(lines[1]).toBe('"1","s1","n","u","user","text",,"leak_check_pending",,"t"');
    expect(lines[2]).toBe('"2","s1","n","u","user","text","verified text",,,"t"');
    expect(res.text).not.toContain('never checked text');
    expect(mocks.logDataAccess.mock.calls[0][0].detail).toMatchObject({ gate: 'verified_only', rowCount: 2 });
  });

  it('JSON carries redaction_hold on every row', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/export?exportType=full&format=json');
    expect(res.body).toEqual(GATED_ROWS);
  });

  it('a single-session researcher export is gated too, whatever the session state', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/export?sessionId=s1&format=csv');
    expect(mocks.getFullExport.mock.calls[0][3]).toEqual({ verifiedOnly: true });
    expect(res.text.split('\n')[0]).toBe('id,session_id,role,message_type,message,redaction_hold,extras,created_at');
  });

  it('metadata and aggregated exports carry no message text and are unchanged', async () => {
    const meta = await request(appAs('researcher')).get('/admin/api/export?exportType=metadata&format=csv');
    expect(meta.text.split('\n')[0]).not.toContain('redaction_hold');
    expect(mocks.getMetadataExport.mock.calls).toEqual([[FILTERS, 1]]);
    const agg = await request(appAs('researcher')).get('/admin/api/export?exportType=aggregated&format=csv');
    expect(agg.text.split('\n')[0]).not.toContain('redaction_hold');
  });

  it("a therapist's raw export of an assigned session is not gated", async () => {
    const res = await request(appAs('therapist')).get('/admin/api/export?sessionId=s1&format=csv');
    expect(res.status).toBe(200);
    expect(mocks.getFullExport.mock.calls).toEqual([[{ ...FILTERS, sessionId: 's1' }, 'content', null]]);
    expect(res.text).not.toContain('redaction_hold');
  });

  it('dataset export: verifiedOnly is passed and audited', async () => {
    await request(appAs('researcher')).get(
      '/admin/api/export/dataset?asOf=2026-08-31T23:59:59Z&includeTranscripts=true',
    );
    expect(dataset.buildDataset.mock.calls).toEqual([
      ['2026-08-31T23:59:59Z', { includeTranscripts: true, verifiedOnly: true, orgId: 1 }],
    ]);
    expect(mocks.logDataAccess.mock.calls[0][0].detail).toEqual({
      asOf: '2026-08-31T23:59:59Z',
      includeTranscripts: true,
      gate: 'verified_only',
      orgId: 1,
    });
  });
});
