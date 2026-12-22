// session_config.csv / prompt_versions.csv (PRD R1): the per-session version
// record in the dataset export. A session without a record exports its status
// and empty cells, never a default.
import { describe, it, expect, vi } from 'vitest';

const { exportRows, promptRows } = vi.hoisted(() => ({ exportRows: vi.fn(), promptRows: vi.fn() }));
vi.mock('../db/sessionConfigRecords.queries.js', () => ({
  getSessionConfigExportRows: exportRows,
  getPromptVersionsExportRows: promptRows,
}));

import {
  SESSION_CONFIG_COLUMNS,
  SESSION_CONFIG_FILES,
  promptColumn,
  sessionConfigExportCells,
  switchColumn,
} from './sessionConfigExport.js';
import { toCsv } from './datasetExport.service.js';
import type { SessionConfigExportRow } from '../db/sessionConfigRecords.queries.js';
import {
  SAFETY_PROMPT_IDS,
  SESSION_CONFIG_RECORD_VERSION,
  registrySwitchIds,
  type SessionConfigSnapshot,
} from '../utils/sessionConfigRecord.js';

const snapshot: SessionConfigSnapshot = {
  version: SESSION_CONFIG_RECORD_VERSION,
  session: { channel: 'voice', voice_vendor: 'openai', variant: 'standard' },
  models: {
    chat: null,
    voice: 'gpt-live-1.2',
    voice_backend: 'gpt-5.6-terra',
    assessor: 'gpt-4o-mini',
    redaction: 'gpt-5',
  },
  prompts: {
    base: { hash: 'b'.repeat(64), label: 'code default (DEFAULT_SYSTEM_PROMPT)' },
    session: { hash: 'c'.repeat(64) },
    safety: { risk_assessor: 'd'.repeat(64), redaction: 'unknown' },
  },
  switches: {
    'features.voice_enabled': { state: 'set', value: true },
    'features.proactive_offering': { state: 'set', value: { mode: 'ab_test' } },
    'env.LIVE_FILTERED_REPLY_HANDOFF': { state: 'absent' },
    'shadow_risk_scorer.enabled': { state: 'unknown' },
    'features.flag_nobody_registered': { state: 'set', value: ['x'] },
    'features.flag_unreadable': { state: 'unknown' },
  },
  evaluated_config_fingerprint: 'f'.repeat(64),
  app_commit: 'abc1234',
};

const recorded: SessionConfigExportRow = {
  session_pseudo_id: 'S0002',
  started_at: '2026-12-22T10:00:00Z',
  status: 'recorded',
  record_version: SESSION_CONFIG_RECORD_VERSION,
  config_hash: 'a'.repeat(64),
  channel: 'voice',
  variant: 'standard',
  voice_vendor: 'openai',
  chat_model: null,
  voice_model: 'gpt-live-1.2',
  voice_model_reported: null,
  voice_backend_model: 'gpt-5.6-terra',
  assessor_model: 'gpt-4o-mini',
  redaction_model: 'gpt-5',
  base_prompt_hash: 'b'.repeat(64),
  base_prompt_label: 'code default (DEFAULT_SYSTEM_PROMPT)',
  session_prompt_hash: 'c'.repeat(64),
  evaluated_config_fingerprint: 'f'.repeat(64),
  app_commit: 'abc1234',
  snapshot,
};
const blank = Object.fromEntries(
  Object.keys(recorded)
    .filter((k) => k !== 'session_pseudo_id' && k !== 'started_at')
    .map((k) => [k, null]),
) as unknown as Omit<SessionConfigExportRow, 'session_pseudo_id' | 'started_at'>;
const notRecorded: SessionConfigExportRow = {
  ...blank,
  session_pseudo_id: 'S0001',
  started_at: '2026-11-01T10:00:00Z',
};
const failed: SessionConfigExportRow = { ...notRecorded, session_pseudo_id: 'S0003', status: 'failed' };

describe('session_config.csv columns', () => {
  it('has unique column names, one per registry switch and safety prompt', () => {
    const names = SESSION_CONFIG_COLUMNS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const id of registrySwitchIds()) expect(names, id).toContain(switchColumn(id));
    for (const id of SAFETY_PROMPT_IDS) expect(names, id).toContain(promptColumn(id));
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_]+$/);
    expect(switchColumn('env.SIDEBAND_ENABLED')).toBe('sw_env_SIDEBAND_ENABLED');
    expect(switchColumn('features.voice_enabled')).toBe('sw_features_voice_enabled');
    expect(promptColumn('steer.safety_protocol')).toBe('prompt_steer_safety_protocol');
  });

  it('exports no identifier but the session pseudonym, and no free text', () => {
    const names = SESSION_CONFIG_COLUMNS.map((c) => c.name);
    for (const banned of ['session_id', 'user_id', 'username', 'participant_id', 'instructions', 'content']) {
      expect(names).not.toContain(banned);
    }
  });

  it('every cell a row produces is a declared column', () => {
    const names = new Set(SESSION_CONFIG_COLUMNS.map((c) => c.name));
    for (const key of Object.keys(sessionConfigExportCells(recorded))) expect(names.has(key), key).toBe(true);
  });
});

describe('sessionConfigExportCells', () => {
  it('a recorded session: group key, models, prompt versions and each switch', () => {
    const row = sessionConfigExportCells(recorded);
    expect(row).toMatchObject({
      session_pseudo_id: 'S0002',
      config_record_status: 'recorded',
      config_hash: 'a'.repeat(64),
      app_commit: 'abc1234',
      voice_model: 'gpt-live-1.2',
      voice_backend_model: 'gpt-5.6-terra',
      chat_model: null,
      prompt_risk_assessor: 'd'.repeat(64),
      prompt_redaction: 'unknown',
      sw_features_voice_enabled: 'true',
      sw_features_proactive_offering: '{"mode":"ab_test"}',
      sw_env_LIVE_FILTERED_REPLY_HANDOFF: 'absent',
      sw_shadow_risk_scorer_enabled: 'unknown',
    });
    // A switch the record does not hold stays empty: it is not "absent".
    expect(row.sw_env_SIDEBAND_ENABLED).toBeNull();
    // A flag the registry does not name is still exported.
    expect(row.other_switches).toEqual({
      'features.flag_nobody_registered': ['x'],
      'features.flag_unreadable': 'unknown',
    });
  });

  it('a session with no record: status and nothing else (no default anywhere)', () => {
    const row = sessionConfigExportCells(notRecorded);
    expect(row).toEqual({
      session_pseudo_id: 'S0001',
      session_started_at: '2026-11-01T10:00:00Z',
      config_record_status: 'not_recorded',
    });
  });

  it('a failed capture: status and nothing else', () => {
    expect(sessionConfigExportCells(failed)).toEqual({
      session_pseudo_id: 'S0003',
      session_started_at: '2026-11-01T10:00:00Z',
      config_record_status: 'failed',
    });
  });
});

describe('the export files', () => {
  const file = (name: string) => SESSION_CONFIG_FILES.find((f) => f.file === name)!;

  it('session_config.csv: one line per session, empty cells for the unrecorded one', async () => {
    exportRows.mockResolvedValue({ available: true, rows: [notRecorded, recorded] });
    const spec = file('session_config.csv');
    const rows = await spec.fetch('2026-12-31T23:59:59Z');
    const csv = toCsv(spec.columns, rows);
    const lines = csv.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    const header = lines[0].split(',');
    const cells = lines[1].split(',');
    expect(cells[header.indexOf('config_record_status')]).toBe('"not_recorded"');
    expect(cells[header.indexOf('config_hash')]).toBe('');
    expect(cells[header.indexOf('voice_model')]).toBe('');
    expect(cells[header.indexOf('sw_features_voice_enabled')]).toBe('');
    expect(lines[2]).toContain('"gpt-live-1.2"');
  });

  it('migration 140 not applied: the file still lists every session as not recorded', async () => {
    exportRows.mockResolvedValue({ available: false, rows: [notRecorded] });
    const rows = await file('session_config.csv').fetch('2026-12-31T23:59:59Z');
    expect(rows).toEqual([
      expect.objectContaining({ session_pseudo_id: 'S0001', config_record_status: 'not_recorded' }),
    ]);
  });

  it('prompt_versions.csv: the wording behind each hash', async () => {
    promptRows.mockResolvedValue([
      {
        prompt_hash: 'd'.repeat(64),
        kind: 'risk_assessor',
        label: null,
        content: 'You are a clinical risk-assessment assistant',
        char_count: 44,
        first_seen_at: new Date('2026-12-22T00:00:00Z'),
        first_seen_commit: 'abc1234',
      },
    ]);
    const spec = file('prompt_versions.csv');
    const rows = await spec.fetch('2026-12-31T23:59:59Z');
    expect(rows).toEqual([
      {
        prompt_hash: 'd'.repeat(64),
        kind: 'risk_assessor',
        label: null,
        char_count: 44,
        first_seen_commit: 'abc1234',
        content: 'You are a clinical risk-assessment assistant',
      },
    ]);
    // No volatile column (the export is byte-stable for a given as_of).
    expect(spec.columns.map((c) => c.name)).not.toContain('first_seen_at');
  });
});
