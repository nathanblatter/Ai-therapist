// Dataset export of the per-session version record (PRD R1, migration 140):
// session_config.csv (one row per in-scope session, recorded or not) and
// prompt_versions.csv (the wording behind every prompt hash those rows name).
// Registered in DATASET_FILES by datasetExport.service.ts, so the codebook is
// generated from the same column list as the CSV.
//
// Configuration only. Nothing here is participant content: model ids, hashes,
// switch values, and prompt wording stored WITHOUT any participant context.
//
// Not recorded is never a value. A session with no record, a failed record,
// or an environment without migration 140 exports config_record_status and
// empty cells; a switch added to the registry after a session ran exports
// empty for that session. Empty is "not recorded", 'unknown' is "the capture
// could not read it", 'absent' is "not set, the code default applied".
import {
  getPromptVersionsExportRows,
  getSessionConfigExportRows,
  type SessionConfigExportRow,
} from '../db/sessionConfigRecords.queries.js';
import {
  SAFETY_PROMPT_IDS,
  formatSwitchReading,
  registrySwitchDescriptions,
  registrySwitchIds,
} from '../utils/sessionConfigRecord.js';
import type { DatasetColumn, DatasetFileSpec } from './datasetExport.service.js';

type Row = Record<string, unknown>;

const columnSafe = (id: string): string => id.replace(/[^A-Za-z0-9]+/g, '_');
/** Export column of a registry switch, e.g. sw_features_voice_enabled, sw_env_SIDEBAND_ENABLED. */
export const switchColumn = (id: string): string => `sw_${columnSafe(id)}`;
/** Export column of a safety prompt hash, e.g. prompt_risk_assessor, prompt_steer_safety_protocol. */
export const promptColumn = (id: string): string => `prompt_${columnSafe(id)}`;

const SCALAR_COLUMNS: DatasetColumn[] = [
  { name: 'session_pseudo_id', type: 'string', source: 'research_pseudonyms', notes: 'Join key to sessions.csv.' },
  { name: 'session_started_at', type: 'timestamp', source: 'therapy_sessions.created_at' },
  {
    name: 'config_record_status',
    type: 'string',
    source: 'session_config_records.status',
    values: 'recorded, failed, not_recorded',
    notes:
      'recorded = captured at session start. failed = the capture failed at session start. not_recorded = no record (the session predates migration 140, or nothing could be written). For failed and not_recorded every other column is empty: the configuration is NOT KNOWN and must not be assumed.',
  },
  { name: 'record_version', type: 'int', source: 'session_config_records.record_version' },
  {
    name: 'config_hash',
    type: 'string',
    source: 'session_config_records.config_hash',
    notes:
      'GROUP KEY. sha256 over this session channel, voice vendor, model ids, base and safety prompt hashes and every switch. Same hash = same configuration. Excludes app_commit and per-session assignments (experiment arm, language, voice, recovery start): group by (config_hash, app_commit) for strict identity.',
  },
  {
    name: 'app_commit',
    type: 'string',
    source: 'session_config_records.app_commit',
    notes: "Git commit of the running build; 'unknown' when the build carried none.",
  },
  { name: 'channel', type: 'string', source: 'session_config_records.channel', values: 'chat, voice' },
  {
    name: 'variant',
    type: 'string',
    source: 'session_config_records.variant',
    values: 'standard, recovery, handoff_continuation, voice_resumed, lazy',
    notes: 'How the session started. Not part of config_hash.',
  },
  { name: 'voice_vendor', type: 'string', source: 'session_config_records.voice_vendor', values: 'openai, xai' },
  {
    name: 'chat_model',
    type: 'string',
    source: 'session_config_records.chat_model',
    notes:
      "Model columns: empty = does not apply to this channel (or not recorded); 'unknown' = applies, not determined.",
  },
  { name: 'voice_model', type: 'string', source: 'session_config_records.voice_model', notes: 'As requested.' },
  {
    name: 'voice_model_reported',
    type: 'string',
    source: 'session_config_records.voice_model_reported',
    notes: 'The id the vendor reported for the session, when it reports one. Not part of config_hash.',
  },
  { name: 'voice_backend_model', type: 'string', source: 'session_config_records.voice_backend_model' },
  { name: 'assessor_model', type: 'string', source: 'session_config_records.assessor_model' },
  {
    name: 'redaction_model',
    type: 'string',
    source: 'session_config_records.redaction_model',
    notes: 'The redaction model of the build the session started on; redaction itself runs after the session.',
  },
  {
    name: 'base_prompt_hash',
    type: 'string',
    source: 'session_config_records.base_prompt_hash',
    notes: 'Configured base prompt for the channel (crisis text and modality resolved). Text in prompt_versions.csv.',
  },
  { name: 'base_prompt_label', type: 'string', source: 'session_config_records.base_prompt_label' },
  {
    name: 'session_prompt_hash',
    type: 'string',
    source: 'session_config_records.session_prompt_hash',
    notes:
      'The prompt assembled for this session without its participant context (arm, language and tool guidance applied). Not part of config_hash. Text in prompt_versions.csv.',
  },
  {
    name: 'evaluated_config_fingerprint',
    type: 'string',
    source: 'session_config_records.evaluated_config_fingerprint',
    notes:
      'The red-team config gate fingerprint of system_config at session start (docs/redteam.md). Not part of config_hash.',
  },
];

function buildColumns(): DatasetColumn[] {
  const descriptions = registrySwitchDescriptions();
  return [
    ...SCALAR_COLUMNS,
    ...SAFETY_PROMPT_IDS.map(
      (id): DatasetColumn => ({
        name: promptColumn(id),
        type: 'string',
        source: `session_config_records.snapshot->'prompts'->'safety'->'${id}'`,
        values: "sha256 hex, or 'unknown'",
        notes: 'Prompt version (hash of the exact text). Text in prompt_versions.csv.',
      }),
    ),
    ...registrySwitchIds().map(
      (id): DatasetColumn => ({
        name: switchColumn(id),
        type: 'string',
        source: `session_config_records.snapshot->'switches'->'${id}'`,
        values: "the value, 'absent' (not set: code default applied), 'unknown' (could not be read)",
        notes: descriptions[id],
      }),
    ),
    {
      name: 'other_switches',
      type: 'json',
      source: "session_config_records.snapshot->'switches' (ids not in the registry)",
      notes:
        "Switches present at session start that the registry does not name (system_config.features fields, and any other system_config row shaped {\"enabled\": boolean}, recorded as <key>.enabled): id -> value, or the word 'absent' / 'unknown'. They are part of config_hash, except the rows the code lists as not affecting a session (NOT_SAFETY_SWITCHES: post-session analysis, staff notification), which are recorded here only.",
    },
  ];
}

export const SESSION_CONFIG_COLUMNS: DatasetColumn[] = buildColumns();

/** One session_config.csv row. */
export function sessionConfigExportCells(r: SessionConfigExportRow): Row {
  const row: Row = {
    session_pseudo_id: r.session_pseudo_id,
    session_started_at: r.started_at,
    config_record_status: r.status ?? 'not_recorded',
  };
  // A failed record and a missing one carry nothing else.
  if (r.status !== 'recorded' || !r.snapshot) return row;
  Object.assign(row, {
    record_version: r.record_version,
    config_hash: r.config_hash,
    app_commit: r.app_commit,
    channel: r.channel,
    variant: r.variant,
    voice_vendor: r.voice_vendor,
    chat_model: r.chat_model,
    voice_model: r.voice_model,
    voice_model_reported: r.voice_model_reported,
    voice_backend_model: r.voice_backend_model,
    assessor_model: r.assessor_model,
    redaction_model: r.redaction_model,
    base_prompt_hash: r.base_prompt_hash,
    base_prompt_label: r.base_prompt_label,
    session_prompt_hash: r.session_prompt_hash,
    evaluated_config_fingerprint: r.evaluated_config_fingerprint,
  });
  const safety = r.snapshot.prompts?.safety ?? {};
  for (const id of SAFETY_PROMPT_IDS) row[promptColumn(id)] = safety[id] ?? null;
  const switches = r.snapshot.switches ?? {};
  const registry = registrySwitchIds();
  // A switch this record does not hold (registered after the session) stays empty.
  for (const id of registry) row[switchColumn(id)] = switches[id] ? formatSwitchReading(switches[id]) : null;
  const known = new Set(registry);
  // A json cell: the value itself when set, else the word (absent / unknown).
  const others: Record<string, unknown> = {};
  for (const id of Object.keys(switches).sort()) {
    if (known.has(id)) continue;
    const reading = switches[id];
    others[id] = reading.state === 'set' ? reading.value : formatSwitchReading(reading);
  }
  row.other_switches = Object.keys(others).length ? others : null;
  return row;
}

// Both readers take the export's organisation scope (BuildOptions.orgId) and
// apply it in SQL; without one the call is the one-argument call it was.
const isOrgScoped = (orgId: number | null | undefined): orgId is number => orgId !== null && orgId !== undefined;

async function fetchSessionConfig(asOf: string, orgId?: number | null): Promise<Row[]> {
  const { rows } = isOrgScoped(orgId)
    ? await getSessionConfigExportRows(asOf, orgId)
    : await getSessionConfigExportRows(asOf);
  return rows.map(sessionConfigExportCells);
}

async function fetchPromptVersions(asOf: string, orgId?: number | null): Promise<Row[]> {
  const rows = isOrgScoped(orgId)
    ? await getPromptVersionsExportRows(asOf, orgId)
    : await getPromptVersionsExportRows(asOf);
  return rows.map((r) => ({
    prompt_hash: r.prompt_hash,
    kind: r.kind,
    label: r.label,
    char_count: r.char_count,
    first_seen_commit: r.first_seen_commit,
    content: r.content,
  }));
}

export const SESSION_CONFIG_FILES: DatasetFileSpec[] = [
  {
    file: 'session_config.csv',
    description:
      'Per-session version record (PRD R1, migration 140): the model ids, prompt versions, app commit and the value of every safety switch each session STARTED under, captured once at session start. One row per non-demo session with created_at <= as_of, whether or not it has a record. Use config_hash to group sessions by configuration; a model change is a change of config_hash. Empty cell = not recorded for that session; never read an empty cell as off or as a default. A switch changed while a session was running is not reflected (the record is the state at the start).',
    fetch: fetchSessionConfig,
    columns: SESSION_CONFIG_COLUMNS,
  },
  {
    file: 'prompt_versions.csv',
    description:
      'The exact wording behind every prompt hash named in session_config.csv (base_prompt_hash, session_prompt_hash, prompt_* columns). Configuration text only: stored without any participant memory or check-in. Empty when migration 140 is not applied.',
    fetch: fetchPromptVersions,
    columns: [
      { name: 'prompt_hash', type: 'string', source: 'prompt_versions.prompt_hash', values: 'sha256 hex of content' },
      {
        name: 'kind',
        type: 'string',
        source: 'prompt_versions.kind',
        values: 'base.realtime, base.chat, session, risk_assessor, steer.*, redaction, code_prompts',
        notes: 'What the text was when first stored.',
      },
      { name: 'label', type: 'string', source: 'prompt_versions.label' },
      { name: 'char_count', type: 'int', source: 'prompt_versions.char_count' },
      { name: 'first_seen_commit', type: 'string', source: 'prompt_versions.first_seen_commit' },
      { name: 'content', type: 'string', source: 'prompt_versions.content' },
    ],
  },
];
