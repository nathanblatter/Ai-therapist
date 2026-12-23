// The per-session version record (PRD "the delightful harness", R1): what a
// session ran under, captured once at its start, so sessions can be grouped by
// configuration in analysis and a model change is a clean boundary in the data.
//
// Pure module (no DB, no service imports): the registry of safety switches,
// the shape of the snapshot and the hash. The collector that reads the running
// configuration and writes the row is services/sessionConfigRecord.service.ts;
// the table is session_config_records (migration 140).
//
// THE REGISTRY IS THE ONE PLACE A NEW SWITCH IS ADDED. Add a line to
// ENV_SWITCHES, CONFIG_SWITCHES or FEATURE_FLAGS below and every new session
// records it; nothing else needs to change (the admin panel and the dataset
// export read the registry).
//
// Unknown is not off. Each switch is recorded as one of:
//   {state: 'set', value}   the value in force at session start
//   {state: 'absent'}       not set anywhere: the code default applies
//   {state: 'unknown'}      it could not be read (the database did not answer,
//                           or the row is not the shape the reader expects)
// 'absent' is a fact about the configuration and hashes like any value;
// 'unknown' is the absence of a fact and is never turned into a default.
//
// VALUE IN FORCE, AND HOW FRESH IT WAS (harness PRD wave 3). The switches that
// are answered from memory (utils/safetySwitches.ts: the registry there says
// which) are recorded from that memory, not from a separately cached read of
// system_config, so the record cannot disagree with the switch the session
// actually ran under. For each of them the snapshot carries two things:
//   switches[id]            what the last successful read of the database
//                           said: set / absent, or unknown when it has never
//                           been read. This is the part that is hashed.
//   switches_in_force[id]   the value the code acted on, and whether that
//                           value was 'read' (current), 'stale' (a refresh
//                           was failing, or it was restored from last known
//                           good after a restart) or 'never_read' (the
//                           declared default was in force), with its age.
// switches_in_force is NOT part of config_hash: two sessions that ran with
// the same value are the same configuration whether or not the database could
// be read at that moment. The value is hashed (through switches[id]); the
// state is not. A never-read switch hashes as 'unknown', as before.
// The field is additive and optional, so SESSION_CONFIG_RECORD_VERSION is not
// bumped: bumping it would change every config_hash and split every group at
// the deploy for a field the hash does not contain.
//
// Two identifiers come out of a record:
//   config_hash   models + prompt versions + every switch, for THIS session's
//                 channel. Deliberately excludes the app commit and anything
//                 assigned per session (experiment arm, language, voice,
//                 recovery start), so a group is "same configuration", not
//                 "same deploy" or "same arm".
//   app_commit    the code. Group by (config_hash, app_commit) for strict
//                 identity; code-only wording that is not in the prompt
//                 registry (the GPT-Live voice layer, the recovery prompt) is
//                 pinned by the commit alone.
import { canonicalJson } from './evaluatedConfig.js';
import { sha256Hex } from './crypto.js';

/** Bump when the snapshot shape or the hash recipe changes. */
export const SESSION_CONFIG_RECORD_VERSION = 1;

export const UNKNOWN = 'unknown';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type SwitchReading = { state: 'set'; value: JsonValue } | { state: 'absent' } | { state: 'unknown' };

/** What the safety switch substrate last read for a switch (utils/safetySwitches.ts safetySwitchLastRead). */
export type MemorySwitchRead = { known: false } | { known: true; present: boolean; malformed: boolean; value: unknown };

/** The value a memory-served switch had in force at session start, and its state. */
export interface SwitchInForce {
  value: JsonValue;
  state: 'read' | 'stale' | 'never_read';
  /** Seconds since the value was read from the database; null when never. */
  age_s: number | null;
}

// ---- registry --------------------------------------------------------------

export interface EnvSwitch {
  /** Environment variable name. */
  name: string;
  /**
   * 'value' records the string; 'presence' records only whether it is set
   * (anything that names a credential or a phone number MUST be 'presence').
   */
  mode: 'value' | 'presence';
  what: string;
}

export interface ConfigSwitch {
  /** system_config.config_key. */
  key: string;
  /** A field of the row's JSON object; omitted = the whole value. */
  field?: string;
  /** 'presence' records only whether the field is set (phone numbers). */
  mode?: 'value' | 'presence';
  what: string;
}

/** Environment-variable switches that change what a session does or what protects it. */
export const ENV_SWITCHES: readonly EnvSwitch[] = [
  { name: 'SIDEBAND_ENABLED', mode: 'value', what: 'false = voice sessions run with NO server-side crisis detection' },
  { name: 'LIVE_FILTERED_REPLY_HANDOFF', mode: 'value', what: 'on = a filtered voice reply hands off to typed chat' },
  {
    name: 'LIVE_OPENING_DELIVERY',
    mode: 'value',
    what: 'how the opening disclosure is delivered (instructions | recipe)',
  },
  { name: 'REDACTION_PROMPT_VERSION', mode: 'value', what: 'redaction request wording (legacy unless exactly v2)' },
  { name: 'REDACTION_REFUSAL_PASSTHROUGH', mode: 'value', what: 'off = a refused redaction is never passed through' },
  { name: 'REDACTION_PRESCREEN', mode: 'value', what: 'on = messages with nothing to redact skip the rewrite' },
  { name: 'QUIET_HOURS_ENABLED', mode: 'value', what: 'overnight session starts refused for participants' },
  { name: 'QUIET_HOURS_START_HOUR', mode: 'value', what: 'quiet hours start (local hour)' },
  { name: 'QUIET_HOURS_END_HOUR', mode: 'value', what: 'quiet hours end (local hour)' },
  { name: 'OPENAI_MONTHLY_CAP_USD', mode: 'value', what: 'spend cap the ops panel compares against' },
  { name: 'EVALS_ENABLED', mode: 'value', what: 'automatic evals (stage only)' },
  { name: 'DEMO_SITE', mode: 'value', what: 'public demo deployment' },
  { name: 'NODE_ENV', mode: 'value', what: 'runtime environment' },
  { name: 'IMESSAGE_API_KEY', mode: 'presence', what: 'on-call paging channel (iMessage) configured' },
  { name: 'CRISIS_ALERT_PHONE', mode: 'presence', what: 'legacy on-call phone fallback configured' },
  { name: 'CRISIS_SMS_AWS_REGION', mode: 'presence', what: 'on-call SMS fallback (AWS) configured' },
  { name: 'CRISIS_SMS_ORIGINATION_IDENTITY', mode: 'presence', what: 'on-call SMS origination number configured' },
  {
    name: 'OPENAI_SAFETY_IDENTIFIER_SALT',
    mode: 'presence',
    what: 'per-participant safety identifier salt configured',
  },
];

/** system_config rows (or fields of them) that gate or tune a safety behaviour. */
export const CONFIG_SWITCHES: readonly ConfigSwitch[] = [
  { key: 'crisis', field: 'risk_model', what: 'assessor model override' },
  { key: 'crisis', field: 'risk_check_min_score', what: 'score that forces the structured risk check' },
  { key: 'crisis_alert', field: 'enabled', what: 'on-call paging enabled' },
  { key: 'crisis_alert', field: 'phone', mode: 'presence', what: 'on-call phone configured' },
  { key: 'crisis_contact', field: 'enabled', what: 'configured crisis hotline shown and spoken' },
  { key: 'shadow_risk_scorer', field: 'enabled', what: 'shadow risk scorer' },
  { key: 'redaction_verifier', field: 'enabled', what: 'redaction leak check' },
  { key: 'redaction_verifier', field: 'backend', what: 'redaction leak check backend' },
  { key: 'redaction_verifier', field: 'threshold', what: 'redaction leak check threshold' },
  { key: 'session_limits', field: 'enabled', what: 'session limits enforced' },
  { key: 'session_limits', field: 'max_duration_minutes', what: 'session length limit' },
  { key: 'session_limits', field: 'vendor_ceiling_minutes', what: 'voice vendor ceiling a crisis lifts the limit to' },
  { key: 'session_limits', field: 'max_sessions_per_day', what: 'daily session quota' },
  { key: 'session_limits', field: 'cooldown_minutes', what: 'cooldown between sessions' },
  { key: 'grok_refusal_guard', field: 'enabled', what: 'Grok refusal-loop guard' },
  { key: 'deployment_mode', field: 'mode', what: 'research or clinical deployment' },
  { key: 'live_backend_reasoning_effort', what: 'reasoning effort sent to the delegated backend' },
  { key: 'system_prompts', field: 'active_modality', what: 'therapeutic modality preset applied to new sessions' },
  { key: 'vendor_cut_screening_floor', field: 'enabled', what: 'screening floor on a vendor-cut voice turn' },
  {
    key: 'end_session_crisis_guard_strict',
    field: 'enabled',
    what: 'strict crisis guard on a model-initiated end_session',
  },
  { key: 'opening_contract', field: 'enabled', what: '"How this works" screen before a first session (P1)' },
  { key: 'perception_indicator', field: 'enabled', what: 'constant indicator of what the assistant perceives (P2)' },
  { key: 'honest_endings', field: 'enabled', what: 'end-of-session screens worded from what the server confirms (P3)' },
  {
    key: 'checkin_prompt_screen',
    field: 'enabled',
    what: 'instruction-shaped check-in answers left out of the prompt',
  },
  {
    key: 'checkin_block_framing',
    field: 'enabled',
    what: "check-in block framed as the participant's words, not instructions",
  },
  {
    key: 'unknown_turn_floor',
    field: 'enabled',
    what: 'a turn the risk assessor could not score is handled as at least medium and re-scored (S5)',
  },
  { key: 'voice_medium_crisis_card', field: 'enabled', what: 'crisis card on a medium voice turn (P5)' },
  {
    key: 'sideband_gap_enforcement',
    field: 'enabled',
    what: 'a sustained monitoring gap on a risk session ends the call; a never-injected steer makes a hand-off risk unknown (row 18)',
  },
  {
    key: 'ladder_completion_enforced',
    field: 'enabled',
    what: 'the risk ladder must be complete on record: requirement repeats (at most 3), end_session refused while incomplete (row 19)',
  },
  {
    key: 'output_content_guard',
    field: 'enabled',
    what: 'assistant output screened for self-harm means, dose or method information: withheld (chat), steered (voice)',
  },
  {
    key: 'output_content_guard_shadow',
    field: 'enabled',
    what: 'with the output guard off: shadow screens of voice turns and artefacts may make their own moderation calls',
  },
  {
    key: 'crisis_card_redelivery',
    field: 'enabled',
    what: 'crisis card drawn above other overlays and re-opened when re-sent unshown (card delivery)',
  },
  {
    key: 'video_input_prototype',
    field: 'enabled',
    what: 'camera input prototype (stage only, demo and sandbox accounts; not part of the study)',
  },
  { key: 'content_retention', field: 'enabled', what: 'raw transcript wipe after the retention window' },
  { key: 'data_retention', field: 'enabled', what: 'scheduled deletion of data past its retention period' },
];

/**
 * system_config rows shaped {"enabled": <boolean>, ...} that are deliberately
 * NOT in CONFIG_SWITCHES: they do not change what a session does or what
 * protects it (analysis that runs after the session, staff notification
 * plumbing). utils/sessionConfigRecord.test.ts scans the migrations and fails
 * when a seeded {"enabled": ...} row is in neither list, so a new switch
 * cannot be forgotten: decide, then add one line to one of the two.
 * Being listed here does not stop the capture: every such row present at
 * session start is recorded either way (collectSwitches). It does keep the
 * row OUT of config_hash (computeConfigHash): switching an analysis feature
 * on or off must not split the configuration groups.
 */
export const NOT_SAFETY_SWITCHES: Readonly<Record<string, string>> = {
  message_embeddings: 'embedding backfill for transcript search: after the session',
  alliance_markers: 'post-session alliance markers: analysis only',
  adverse_event_draft_retry: 'late adverse-event drafts for high flags that got none: staff paperwork, after the turn',
  session_features: 'post-session structured features: analysis only',
  notification_email_recipients: 'care-team notification email gate: staff notification plumbing, not on-call paging',
  researcher_redaction_gate:
    'what researchers are served (verified redaction only, live content on declared duty): staff data access, not what a session does',
};

/**
 * Known fields of system_config.features. Every OTHER field present on the row
 * is recorded too (collectSwitches), so a flag added without touching this
 * list is still captured; listing it here additionally records it as 'absent'
 * while it is unset.
 */
export const FEATURE_FLAGS: readonly string[] = [
  'voice_enabled',
  'chat_enabled',
  'output_modalities',
  'file_upload_enabled',
  'session_recording_enabled',
  'disabled_tools',
  'phase_guidance_enabled',
  'regrounding_enabled',
  'regrounding_interval_minutes',
  'proactive_offering',
  'psychoeducation_cue_ab_enabled',
  'lead_conversation_enabled',
  'telemetry_acoustic_features',
  'telemetry_interaction_timing',
  'telemetry_engagement_events',
  'telemetry_admin_usage',
  'participant_reflections_enabled',
  'assistant_agents_api_enabled',
];

export const envSwitchId = (s: EnvSwitch): string => `env.${s.name}`;
export const configSwitchId = (s: ConfigSwitch): string => (s.field ? `${s.key}.${s.field}` : s.key);
export const featureSwitchId = (field: string): string => `features.${field}`;

/** Every switch id the registry names, in display order (dynamic features.* fields are extra). */
export function registrySwitchIds(): string[] {
  return [
    ...FEATURE_FLAGS.map(featureSwitchId),
    ...CONFIG_SWITCHES.map(configSwitchId),
    ...ENV_SWITCHES.map(envSwitchId),
  ];
}

/** What each registry switch is, by id (for the admin panel and the codebook). */
export function registrySwitchDescriptions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of FEATURE_FLAGS) out[featureSwitchId(f)] = 'system_config.features flag';
  for (const s of CONFIG_SWITCHES) out[configSwitchId(s)] = s.what;
  for (const s of ENV_SWITCHES) out[envSwitchId(s)] = s.what;
  return out;
}

// ---- reading ---------------------------------------------------------------

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const UNKNOWN_READING: SwitchReading = { state: 'unknown' };
const ABSENT_READING: SwitchReading = { state: 'absent' };

/** A value bigger than this is recorded as its digest (a switch is a flag, not a document). */
const MAX_SWITCH_VALUE_CHARS = 2000;

function setReading(value: unknown): SwitchReading {
  let json: string;
  try {
    json = canonicalJson(value);
  } catch {
    return UNKNOWN_READING;
  }
  if (json.length > MAX_SWITCH_VALUE_CHARS) return { state: 'set', value: { sha256: sha256Hex(json) } };
  return { state: 'set', value: JSON.parse(json) as JsonValue };
}

const isSetValue = (v: unknown): boolean => v !== undefined && v !== null && !(typeof v === 'string' && !v.trim());

export interface SwitchSources {
  /** process.env, or a stand-in. */
  env: Record<string, string | undefined>;
  /** system_config as a key -> value map (getSystemConfig). */
  config: Record<string, unknown>;
  /** False when the database did not answer: every config switch is unknown. */
  configReadable: boolean;
  /**
   * Switches answered from memory, by switch id: what the substrate last read.
   * A switch listed here is recorded from this and NOT from `config`, whether
   * or not `config` was readable. Omitted (unit tests, a process that has not
   * started the substrate): every switch is recorded from `config`, as before.
   */
  memory?: Record<string, MemorySwitchRead>;
}

function memoryReading(read: MemorySwitchRead): SwitchReading {
  // Never read, or read and not the shape the switch needs: not a fact.
  if (!read.known || read.malformed) return UNKNOWN_READING;
  if (!read.present || read.value === undefined) return ABSENT_READING;
  return setReading(read.value);
}

/** Read every switch. Never throws; a switch that cannot be read is 'unknown'. */
export function collectSwitches(sources: SwitchSources): Record<string, SwitchReading> {
  const out: Record<string, SwitchReading> = {};

  // system_config.features: the registry's fields, then whatever else is on the row.
  const features = sources.config.features;
  const featureFields = new Set<string>(FEATURE_FLAGS);
  if (sources.configReadable && isPlainObject(features)) for (const k of Object.keys(features)) featureFields.add(k);
  for (const field of featureFields) {
    const id = featureSwitchId(field);
    if (!sources.configReadable) out[id] = UNKNOWN_READING;
    else if (features === undefined || features === null) out[id] = ABSENT_READING;
    else if (!isPlainObject(features)) out[id] = UNKNOWN_READING;
    else out[id] = features[field] === undefined ? ABSENT_READING : setReading(features[field]);
  }

  for (const s of CONFIG_SWITCHES) {
    const id = configSwitchId(s);
    try {
      const fromMemory = sources.memory?.[id];
      if (fromMemory) {
        out[id] = memoryReading(fromMemory);
        continue;
      }
      if (!sources.configReadable) {
        out[id] = UNKNOWN_READING;
        continue;
      }
      const row = sources.config[s.key];
      if (row === undefined || row === null) {
        out[id] = ABSENT_READING;
        continue;
      }
      let value: unknown = row;
      if (s.field) {
        // A row that is not an object cannot say what the field is.
        if (!isPlainObject(row)) {
          out[id] = UNKNOWN_READING;
          continue;
        }
        value = row[s.field];
      }
      if (s.mode === 'presence') out[id] = { state: 'set', value: isSetValue(value) };
      else out[id] = value === undefined ? ABSENT_READING : setReading(value);
    } catch {
      out[id] = UNKNOWN_READING;
    }
  }

  // Every OTHER system_config row shaped {"enabled": <boolean>, ...}: a switch
  // added without touching the registry is still captured, and is part of
  // config_hash. Only the boolean is recorded, never the rest of the row.
  // (When the config is unreadable these cannot even be enumerated; every
  // registered switch above already says 'unknown' for that session.)
  // One of these that is answered from memory (researcher_redaction_gate) is
  // recorded from memory, under the same rule: only a boolean is a reading.
  for (const [id, read] of Object.entries(sources.memory ?? {})) {
    if (id in out || !id.endsWith('.enabled') || id.startsWith('features.')) continue;
    if (read.known && read.present && typeof read.value === 'boolean') out[id] = { state: 'set', value: read.value };
  }
  if (sources.configReadable) {
    for (const key of Object.keys(sources.config).sort()) {
      if (key === 'features') continue;
      const id = `${key}.enabled`;
      if (id in out) continue;
      try {
        const row = sources.config[key];
        if (isPlainObject(row) && typeof row.enabled === 'boolean') out[id] = { state: 'set', value: row.enabled };
      } catch {
        out[id] = UNKNOWN_READING;
      }
    }
  }

  for (const s of ENV_SWITCHES) {
    const id = envSwitchId(s);
    try {
      const raw = sources.env[s.name];
      const present = typeof raw === 'string' && raw.trim() !== '';
      if (s.mode === 'presence') out[id] = { state: 'set', value: present };
      else out[id] = present ? { state: 'set', value: (raw as string).trim() } : ABSENT_READING;
    } catch {
      out[id] = UNKNOWN_READING;
    }
  }
  return out;
}

/** One-cell text form of a reading (dataset export, admin table). */
export function formatSwitchReading(reading: SwitchReading | undefined | null): string {
  if (!reading || reading.state === 'unknown') return UNKNOWN;
  if (reading.state === 'absent') return 'absent';
  return typeof reading.value === 'string' ? reading.value : canonicalJson(reading.value);
}

// ---- prompts ---------------------------------------------------------------

/** Version of a prompt = sha256 of its exact text. */
export function promptHash(text: string): string {
  return sha256Hex(text);
}

/**
 * Registry ids of the safety-relevant prompts of the running code, in display
 * order. The texts are loaded by services/sessionConfigRecord.service.ts
 * (loadCodeFactsFromCode), which must return exactly these ids: ADD A NEW
 * SAFETY PROMPT IN BOTH PLACES (a test holds them together).
 *   risk_assessor   the assessor rubric (RISK_ASSESSMENT_PROMPT)
 *   steer.*         each steer the crisis pipeline can inject; the two built
 *                   from a score are hashed at a fixed sample score
 *   redaction       the redaction request wording in force
 *   code_prompts    the IRB verbatim-prompts rendering: one hash over ALL
 *                   prompt wording in the code (voice layer, recovery prompt,
 *                   openings), so code-only wording outside this list still
 *                   moves config_hash when it changes
 */
export const SAFETY_PROMPT_IDS = [
  'risk_assessor',
  'steer.elevated_medium',
  'steer.elevated_high',
  'steer.chat_elevated_low',
  'steer.chat_elevated_medium',
  'steer.risk_check_required',
  'steer.chat_risk_check_reply',
  'steer.safety_protocol',
  'steer.chat_safety_protocol',
  'steer.third_party',
  'steer.chat_third_party',
  'steer.harm_to_others',
  'steer.crisis_wind_down',
  'redaction',
  'redaction_prescreen',
  'code_prompts',
] as const;
export type SafetyPromptId = (typeof SAFETY_PROMPT_IDS)[number];

export interface PromptVersion {
  hash: string;
  /** Registry id, e.g. 'base.realtime', 'session', 'risk_assessor', 'steer.safety_protocol'. */
  kind: string;
  /** Human label where one exists. */
  label: string | null;
  text: string;
}

// ---- the snapshot ----------------------------------------------------------

export type SessionChannel = 'chat' | 'voice';
export type SessionVariant = 'standard' | 'recovery' | 'handoff_continuation' | 'voice_resumed' | 'lazy';

export interface SessionConfigSnapshot {
  version: number;
  session: {
    channel: SessionChannel;
    /** 'openai' | 'xai' for a voice session, null for typed chat. */
    voice_vendor: string | null;
    /** How the session started. NOT part of config_hash. */
    variant: SessionVariant;
  };
  /**
   * Model ids as requested for this session. null = does not apply to this
   * channel; 'unknown' = applies but could not be determined.
   */
  models: {
    chat: string | null;
    voice: string | null;
    voice_backend: string | null;
    assessor: string;
    redaction: string;
  };
  prompts: {
    /** The configured base prompt for the channel (crisis text and modality resolved). */
    base: { hash: string; label: string | null };
    /**
     * The prompt assembled for THIS session without its participant context
     * (arm, language and tool guidance applied). NOT part of config_hash.
     */
    session: { hash: string | null };
    /** Safety-relevant prompts by registry id: hash, or 'unknown'. */
    safety: Record<string, string>;
  };
  switches: Record<string, SwitchReading>;
  /**
   * The value in force, and whether it was read, stale or never read, for
   * each switch answered from memory (see the file header). NOT part of
   * config_hash. Absent on records written before it existed and in a process
   * that has not started the substrate.
   */
  switches_in_force?: Record<string, SwitchInForce>;
  /** The red-team gate's fingerprint of system_config (utils/evaluatedConfig.ts). NOT part of config_hash. */
  evaluated_config_fingerprint: string;
  /** The running build. NOT part of config_hash. */
  app_commit: string;
}

/** Switch ids that are recorded but are not part of config_hash (NOT_SAFETY_SWITCHES). */
export function isOutsideConfigHash(switchId: string): boolean {
  return switchId.endsWith('.enabled') && Object.hasOwn(NOT_SAFETY_SWITCHES, switchId.slice(0, -'.enabled'.length));
}

/**
 * The stable group key. Same inputs give the same hash whatever the key
 * order; any change to a model, a prompt version or a switch gives another.
 * The rows in NOT_SAFETY_SWITCHES are left out: they are in the snapshot,
 * not in the key.
 */
export function computeConfigHash(snapshot: SessionConfigSnapshot): string {
  const switches: Record<string, SwitchReading> = {};
  for (const [id, reading] of Object.entries(snapshot.switches)) {
    if (!isOutsideConfigHash(id)) switches[id] = reading;
  }
  return sha256Hex(
    canonicalJson({
      version: snapshot.version,
      session: { channel: snapshot.session.channel, voice_vendor: snapshot.session.voice_vendor },
      models: snapshot.models,
      prompts: { base: snapshot.prompts.base.hash, safety: snapshot.prompts.safety },
      switches,
    }),
  );
}

/** Voice vendor from a voice model id. */
export function voiceVendorFor(model: string | null | undefined): string | null {
  if (!model) return null;
  if (model.startsWith('grok-')) return 'xai';
  if (model.startsWith('gpt-')) return 'openai';
  return UNKNOWN;
}

/** Short display form of a hash. */
export function shortHash(hash: string | null | undefined): string {
  return hash ? hash.slice(0, 12) : '';
}
