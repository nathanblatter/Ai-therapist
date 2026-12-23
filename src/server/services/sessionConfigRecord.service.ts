// Writes the per-session version record (PRD "the delightful harness", R1):
// reads the configuration a session is starting under and stores it once in
// session_config_records (migration 140). Shape, registry and hash live in
// utils/sessionConfigRecord.ts; the SQL in db/sessionConfigRecords.queries.ts.
//
// Contract with the session-start routes:
//   - recordSessionConfig NEVER rejects and is not awaited by a route: a
//     session start is never delayed or failed by its record.
//   - When the record cannot be written the failure is logged as an error
//     naming this component and the session, and a status='failed' row is
//     written in its place, so the gap is a fact in the table and the admin
//     surfaces say "not recorded" instead of showing a guess.
//   - When migration 140 is not applied (prod lags) nothing can be written:
//     logged as an error once per process, counted, and every read surface
//     reports "not recorded".
//   - Anything that could not be read is stored as 'unknown', never as a
//     default (utils/sessionConfigRecord.ts).
//
// What is captured is this process's view at the moment of the call: the
// same cached system_config the session's own prompt and flags were just
// resolved from (getSystemConfig, 10-minute cache, invalidated on an admin
// save), the environment, and the prompt constants of the running code.
//
// The switches that are answered from memory (utils/safetySwitches.ts) are
// NOT taken from that cache: they are recorded from the same memory their
// readers ask, with the value in force and whether it was read, stale or
// never read (snapshot.switches_in_force). The cache and the memory are
// refreshed on different clocks, and a record built from the cache could say
// "off" for a session that ran with the switch on.
import { createLogger } from '../utils/logger.js';
import { gitSha } from '../utils/gitSha.js';
import { fingerprintConfigRows } from '../utils/evaluatedConfig.js';
import {
  SAFETY_PROMPT_IDS,
  SESSION_CONFIG_RECORD_VERSION,
  UNKNOWN,
  collectSwitches,
  computeConfigHash,
  promptHash,
  voiceVendorFor,
  type PromptVersion,
  type SafetyPromptId,
  type SessionChannel,
  type SessionConfigSnapshot,
  type JsonValue,
  type MemorySwitchRead,
  type SessionVariant,
  type SwitchInForce,
} from '../utils/sessionConfigRecord.js';
import { SAFETY_SWITCHES, safetySwitchLastRead, safetySwitchesInForce } from '../utils/safetySwitches.js';
import {
  insertFailedSessionConfigRecord,
  insertPromptVersions,
  insertSessionConfigRecord,
  isMigrationMissing,
  setReportedVoiceModel,
} from '../db/sessionConfigRecords.queries.js';

const log = createLogger('sessionConfigRecord');

export interface SessionConfigRecordInput {
  sessionId: string;
  channel: SessionChannel;
  variant?: SessionVariant;
  /** The chat model resolved for a typed-chat session; null for voice. */
  chatModel?: string | null;
  /** The voice model requested for a voice session; null for chat. */
  voiceModel?: string | null;
  /** The delegated backend of a GPT-Live session; null otherwise. */
  voiceBackendModel?: string | null;
  /** The model id the vendor's session-create response named, when it names one. */
  voiceModelReported?: string | null;
  /**
   * The prompt assembled for this session WITHOUT its participant context
   * (no memory block, no check-in). Null when the caller has none.
   * NEVER pass the full instructions: this text is stored in prompt_versions.
   */
  sessionPrompt?: string | null;
}

/** A prompt constant of the running code. */
export interface CodePrompt {
  id: SafetyPromptId;
  label: string | null;
  /** Null when it could not be loaded: recorded as 'unknown'. */
  text: string | null;
}

/** What the running code says, each part null when it could not be read. */
export interface CodeFacts {
  defaultAssessorModel: string | null;
  redactionModel: string | null;
  prompts: CodePrompt[];
}

export interface ConfiguredPromptLike {
  text: string;
  source: 'system_config' | 'code_default';
  lastModified: string | null;
  modality: string | null;
}

export interface RecordDeps {
  getConfig: () => Promise<{ config: Record<string, unknown>; readable: boolean }>;
  /**
   * The switches answered from memory, as they are in force now, and what was
   * last read for each. Null (or the dependency omitted) when the substrate is
   * not running in this process: every switch is then recorded from
   * getConfig, as before.
   */
  memorySwitches?: () => MemorySwitches | null;
  resolveConfiguredPrompt: (sessionType: 'chat' | 'realtime') => Promise<ConfiguredPromptLike>;
  loadCodeFacts: () => Promise<CodeFacts>;
  env: () => Record<string, string | undefined>;
  appCommit: () => string;
  insertPromptVersions: typeof insertPromptVersions;
  insertSessionConfigRecord: typeof insertSessionConfigRecord;
  insertFailedSessionConfigRecord: typeof insertFailedSessionConfigRecord;
}

export interface MemorySwitches {
  inForce: Record<string, SwitchInForce>;
  lastRead: Record<string, MemorySwitchRead>;
}

/** A value as it can be stored in the snapshot (a switch is a flag or a short list). */
function storable(value: unknown): JsonValue {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? null : (JSON.parse(json) as JsonValue);
  } catch {
    return null;
  }
}

/** The substrate's view, at this instant. Null when it is not running here. */
function memorySwitchesNow(): MemorySwitches | null {
  const now = Date.now();
  const inForceNow = safetySwitchesInForce(now);
  if (!inForceNow) return null;
  const inForce: Record<string, SwitchInForce> = {};
  const lastRead: Record<string, MemorySwitchRead> = {};
  for (const spec of SAFETY_SWITCHES) {
    const f = inForceNow[spec.id];
    if (!f) continue;
    inForce[spec.id] = { value: storable(f.value), state: f.state, age_s: f.age_s };
    lastRead[spec.id] = safetySwitchLastRead(spec.id);
  }
  return { inForce, lastRead };
}

/** Test hook: the real reading of the substrate (what realDeps uses). */
export const _memorySwitchesForTests = (): MemorySwitches | null => memorySwitchesNow();

// ---- the running code's prompts --------------------------------------------

/** Canonical inputs for the steers whose text is built from a score and a severity. */
const STEER_SAMPLES = { medium: [50, 'medium'], high: [80, 'high'], low: [30, 'low'] } as const;

async function guarded<T>(what: string, load: () => Promise<T> | T): Promise<T | null> {
  try {
    return await load();
  } catch (err) {
    log.error({ err }, `session config record: could not read ${what}; recording it as unknown`);
    return null;
  }
}

/**
 * The texts behind SAFETY_PROMPT_IDS (utils/sessionConfigRecord.ts, which
 * says what each is): the assessor rubric, every steer, the redaction
 * request, and the IRB verbatim-prompts rendering as one bundle over ALL code
 * wording. ADD A NEW SAFETY PROMPT HERE AND TO THAT LIST. Each module is
 * loaded on its own, so one failing to load costs its entries an 'unknown',
 * not the record.
 */
async function loadCodeFactsFromCode(): Promise<CodeFacts> {
  const detection = await guarded('the assessor rubric', () => import('./crisisDetection.service.js'));
  const steers = await guarded('the steers', () => import('./crisisIntervention.service.js'));
  const redaction = await guarded('the redaction request', () => import('./redaction.service.js'));
  const irb = await guarded('the code prompt bundle', async () => {
    const m = await import('../irb/promptsAttachment.js');
    return { text: m.renderPromptsAttachment(), prepared: m.PREPARED };
  });

  type SteerName = SafetyPromptId extends infer I ? (I extends `steer.${infer N}` ? N : never) : never;
  const steer = (id: SteerName, text: string | undefined | null): CodePrompt => ({
    id: `steer.${id}`,
    label: null,
    text: typeof text === 'string' ? text : null,
  });
  const sample = (fn: ((score: number, severity: string) => string) | undefined, key: keyof typeof STEER_SAMPLES) =>
    fn ? fn(STEER_SAMPLES[key][0], STEER_SAMPLES[key][1]) : null;

  const redactionText = redaction
    ? redaction.redactionPromptVersion() === 'v2'
      ? redaction.REDACTION_BATCH_INSTRUCTIONS_V2
      : redaction.REDACTION_BATCH_INSTRUCTIONS
    : null;

  return {
    defaultAssessorModel: detection?.DEFAULT_RISK_MODEL ?? null,
    redactionModel: redaction?.REDACTION_MODEL ?? null,
    prompts: [
      { id: 'risk_assessor', label: null, text: detection?.RISK_ASSESSMENT_PROMPT ?? null },
      steer('elevated_medium', sample(steers?.steeringGuidance, 'medium')),
      steer('elevated_high', sample(steers?.steeringGuidance, 'high')),
      steer('chat_elevated_low', sample(steers?.buildChatSteeringGuidance, 'low')),
      steer('chat_elevated_medium', sample(steers?.buildChatSteeringGuidance, 'medium')),
      steer('risk_check_required', steers?.RISK_CHECK_REQUIRED_GUIDANCE),
      steer('chat_risk_check_reply', steers?.CHAT_RISK_CHECK_REPLY_GUIDANCE),
      steer('safety_protocol', steers?.SAFETY_PROTOCOL_GUIDANCE),
      steer('chat_safety_protocol', steers?.CHAT_SAFETY_PROTOCOL_GUIDANCE),
      steer('third_party', steers?.THIRD_PARTY_GUIDANCE),
      steer('chat_third_party', steers?.CHAT_THIRD_PARTY_GUIDANCE),
      steer('harm_to_others', steers?.HARM_TO_OTHERS_GUIDANCE),
      steer('crisis_wind_down', steers?.CRISIS_WIND_DOWN_GUIDANCE),
      {
        id: 'redaction',
        label: redaction ? `REDACTION_PROMPT_VERSION=${redaction.redactionPromptVersion()}` : null,
        text: redactionText,
      },
      {
        id: 'redaction_prescreen',
        label: redaction ? `REDACTION_PRESCREEN ${redaction.prescreenEnabled() ? 'on' : 'off'}` : null,
        text: redaction?.PRESCREEN_PROMPT ?? null,
      },
      {
        id: 'code_prompts',
        label: irb ? `IRB verbatim prompts attachment, prepared ${irb.prepared}` : null,
        text: irb?.text ?? null,
      },
    ],
  };
}

// The constants cannot change while the process runs; only the redaction
// wording follows an env var, and that is read at boot too. Loaded once.
let codeFacts: Promise<CodeFacts> | null = null;
function loadCodeFactsOnce(): Promise<CodeFacts> {
  codeFacts ??= loadCodeFactsFromCode();
  return codeFacts;
}

let commit: string | null = null;
function appCommitOnce(): string {
  // gitSha() shells out when GIT_SHA is unset: once per process, not per session.
  commit ??= gitSha() || UNKNOWN;
  return commit;
}

const realDeps: RecordDeps = {
  getConfig: async () => (await import('../utils/sessionHelpers.js')).getSystemConfigChecked(),
  memorySwitches: memorySwitchesNow,
  resolveConfiguredPrompt: async (sessionType) =>
    (await import('../utils/sessionHelpers.js')).resolveConfiguredPrompt(sessionType),
  loadCodeFacts: loadCodeFactsOnce,
  env: () => process.env,
  appCommit: appCommitOnce,
  insertPromptVersions,
  insertSessionConfigRecord,
  insertFailedSessionConfigRecord,
};

// ---- build -----------------------------------------------------------------

export interface BuiltSessionConfigRecord {
  snapshot: SessionConfigSnapshot;
  configHash: string;
  /** Wording to store in prompt_versions (content-addressed; duplicates are harmless). */
  prompts: PromptVersion[];
}

function basePromptLabel(p: ConfiguredPromptLike, sessionType: string): string {
  const where =
    p.source === 'system_config'
      ? `system_config.system_prompts.${sessionType}${p.lastModified ? ` (saved ${p.lastModified})` : ''}`
      : 'code default (DEFAULT_SYSTEM_PROMPT)';
  return p.modality ? `${where}, modality ${p.modality}` : where;
}

/** Read the running configuration into a snapshot. Rejects only if a dependency throws. */
export async function buildSessionConfigRecord(
  input: SessionConfigRecordInput,
  deps: RecordDeps = realDeps,
): Promise<BuiltSessionConfigRecord> {
  // Taken first, and synchronously: the switches as they are in force at the
  // moment the session starts, before anything here waits on the database.
  let memory: MemorySwitches | null = null;
  try {
    memory = deps.memorySwitches?.() ?? null;
  } catch (err) {
    log.error({ err }, 'session config record: could not read the switches in force; recording them from the config');
  }
  const { config, readable } = await deps.getConfig();
  const facts = await deps.loadCodeFacts();
  const sessionType = input.channel === 'chat' ? 'chat' : 'realtime';
  const prompts: PromptVersion[] = [];

  // Base prompt: unknown when the stored prompt could not be read (the code
  // default would be a guess at what system_config holds).
  let base: SessionConfigSnapshot['prompts']['base'] = { hash: UNKNOWN, label: null };
  if (readable) {
    const configured = await deps.resolveConfiguredPrompt(sessionType);
    const label = basePromptLabel(configured, sessionType);
    base = { hash: promptHash(configured.text), label };
    prompts.push({ hash: base.hash, kind: `base.${sessionType}`, label, text: configured.text });
  }

  let sessionPromptHash: string | null = null;
  if (typeof input.sessionPrompt === 'string' && input.sessionPrompt) {
    sessionPromptHash = promptHash(input.sessionPrompt);
    prompts.push({ hash: sessionPromptHash, kind: 'session', label: null, text: input.sessionPrompt });
  }

  const safety: Record<string, string> = {};
  // An id the loader did not return is unknown, not missing from the hash.
  for (const id of SAFETY_PROMPT_IDS) safety[id] = UNKNOWN;
  for (const p of facts.prompts) {
    if (typeof p.text !== 'string' || !p.text) {
      safety[p.id] = UNKNOWN;
      continue;
    }
    safety[p.id] = promptHash(p.text);
    prompts.push({ hash: safety[p.id], kind: p.id, label: p.label, text: p.text });
  }

  // Assessor: the configured override, else the code default; unknown when
  // either half could not be read.
  const crisis = config.crisis as { risk_model?: unknown } | undefined;
  const override = typeof crisis?.risk_model === 'string' && crisis.risk_model ? crisis.risk_model : null;
  const assessor = readable ? (override ?? facts.defaultAssessorModel ?? UNKNOWN) : UNKNOWN;

  const voiceModel = input.channel === 'voice' ? input.voiceModel || UNKNOWN : null;
  const snapshot: SessionConfigSnapshot = {
    version: SESSION_CONFIG_RECORD_VERSION,
    session: {
      channel: input.channel,
      voice_vendor: input.channel === 'voice' ? voiceVendorFor(voiceModel) : null,
      variant: input.variant ?? 'standard',
    },
    models: {
      chat: input.channel === 'chat' ? input.chatModel || UNKNOWN : null,
      voice: voiceModel,
      voice_backend: input.channel === 'voice' ? (input.voiceBackendModel ?? null) : null,
      assessor,
      redaction: facts.redactionModel ?? UNKNOWN,
    },
    prompts: { base, session: { hash: sessionPromptHash }, safety },
    switches: collectSwitches({
      env: deps.env(),
      config,
      configReadable: readable,
      ...(memory ? { memory: memory.lastRead } : {}),
    }),
    ...(memory ? { switches_in_force: memory.inForce } : {}),
    evaluated_config_fingerprint: readable
      ? fingerprintConfigRows(
          Object.entries(config).map(([config_key, config_value]) => ({ config_key, config_value })),
        )
      : UNKNOWN,
    app_commit: deps.appCommit() || UNKNOWN,
  };
  return { snapshot, configHash: computeConfigHash(snapshot), prompts };
}

// ---- write -----------------------------------------------------------------

export type RecordOutcome = 'recorded' | 'already_recorded' | 'failed' | 'migration_missing';

interface WriterStats {
  recorded: number;
  failed: number;
  migrationMissing: number;
  lastFailureAt: string | null;
  lastFailure: string | null;
  /** Start of the current run of failed captures; null while the last capture succeeded or none ran. */
  failingSince: string | null;
  /** Class of the failure behind `failingSince`: never an error message. */
  failingClass: 'capture_failed' | 'migration_missing' | null;
  /** Start of the current run of successful captures. */
  okSince: string | null;
}
const freshStats = (): WriterStats => ({
  recorded: 0,
  failed: 0,
  migrationMissing: 0,
  lastFailureAt: null,
  lastFailure: null,
  failingSince: null,
  failingClass: null,
  okSince: null,
});
const stats: WriterStats = freshStats();
let loggedMigrationMissing = false;

/** Since this process started: how many records were written, and how many sessions have none. */
export function sessionConfigRecordStats(): WriterStats {
  return { ...stats };
}

/** Test hook: the real code-facts loader (the prompt constants of the running code). */
export const _loadCodeFactsForTests = (): Promise<CodeFacts> => loadCodeFactsOnce();

/** Test hook. */
export function _resetSessionConfigRecordStateForTests(): void {
  Object.assign(stats, freshStats());
  loggedMigrationMissing = false;
  codeFacts = null;
  commit = null;
}

function noteFailure(message: string, failingClass: 'capture_failed' | 'migration_missing'): void {
  const now = new Date().toISOString();
  stats.lastFailureAt = now;
  stats.lastFailure = message;
  stats.failingSince ??= now;
  stats.failingClass = failingClass;
  stats.okSince = null;
}

/** A capture reached the table (written now, or already there): the writer works. */
function noteWorking(): void {
  stats.okSince ??= new Date().toISOString();
  stats.failingSince = null;
  stats.failingClass = null;
}

/**
 * The health-strip reading (PRD S3, fifth component "Version record"), from
 * this process's captures since it started:
 *   unknown   no session has started yet, so nothing shows the capture works
 *   degraded  the most recent capture failed (or migration 140 is missing):
 *             sessions are starting without a version record
 *   ok        the most recent capture was written
 * `detail` is a class, never an error message.
 */
export function sessionConfigRecordHealth(): {
  status: 'ok' | 'degraded' | 'unknown';
  since: string | null;
  detail: string | null;
} {
  if (stats.failingSince) return { status: 'degraded', since: stats.failingSince, detail: stats.failingClass };
  if (stats.okSince) return { status: 'ok', since: stats.okSince, detail: null };
  return { status: 'unknown', since: null, detail: 'no_capture_since_start' };
}

function noteMigrationMissing(sessionId: string): RecordOutcome {
  stats.migrationMissing += 1;
  noteFailure('migration 140 not applied', 'migration_missing');
  if (!loggedMigrationMissing) {
    loggedMigrationMissing = true;
    log.error(
      { component: 'session_config_record', sessionId },
      'SESSION CONFIGURATION IS NOT BEING RECORDED: session_config_records does not exist (migration 140 not applied). ' +
        'Every session started until it is applied has no version record. Logged once per process.',
    );
  }
  return 'migration_missing';
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Capture and store the version record of a session that has just been
 * created. Never rejects. Call it after the therapy_sessions row exists and
 * do not await it on a path a participant is waiting on.
 */
export async function recordSessionConfig(
  input: SessionConfigRecordInput,
  deps: RecordDeps = realDeps,
): Promise<RecordOutcome> {
  let failure: unknown;
  try {
    const built = await buildSessionConfigRecord(input, deps);
    try {
      await deps.insertPromptVersions(built.prompts, built.snapshot.app_commit);
    } catch (err) {
      if (isMigrationMissing(err)) return noteMigrationMissing(input.sessionId);
      // The record is still worth having without the wording behind a hash.
      log.error(
        { err, component: 'session_config_record', sessionId: input.sessionId },
        'session config record: prompt wording could not be stored; writing the record with hashes only',
      );
    }
    const inserted = await deps.insertSessionConfigRecord(
      input.sessionId,
      built.configHash,
      built.snapshot,
      input.voiceModelReported || null,
    );
    noteWorking();
    if (!inserted) return 'already_recorded';
    stats.recorded += 1;
    return 'recorded';
  } catch (err) {
    if (isMigrationMissing(err)) return noteMigrationMissing(input.sessionId);
    failure = err;
  }

  stats.failed += 1;
  noteFailure(messageOf(failure), 'capture_failed');
  log.error(
    { err: failure, component: 'session_config_record', sessionId: input.sessionId },
    `SESSION CONFIGURATION NOT RECORDED for ${input.sessionId}: the session runs, but its version record could not be written`,
  );
  try {
    await deps.insertFailedSessionConfigRecord(input.sessionId, SESSION_CONFIG_RECORD_VERSION, messageOf(failure));
  } catch (err) {
    if (isMigrationMissing(err)) return noteMigrationMissing(input.sessionId);
    log.error(
      { err, component: 'session_config_record', sessionId: input.sessionId },
      `SESSION CONFIGURATION NOT RECORDED for ${input.sessionId}, and the failure marker could not be written either: the session has no row at all`,
    );
  }
  return 'failed';
}

/** Fire-and-forget form for the session-start routes. */
export function recordSessionConfigInBackground(input: SessionConfigRecordInput): void {
  void recordSessionConfig(input).catch((err: unknown) => {
    // recordSessionConfig does not reject; this is the last line of defence.
    log.error({ err, component: 'session_config_record', sessionId: input.sessionId }, 'session config record crashed');
  });
}

/**
 * The model id the vendor reported once the session was live (xAI names it on
 * session.created). Written once; never rejects.
 */
export async function noteReportedVoiceModel(sessionId: string, model: string): Promise<void> {
  try {
    await setReportedVoiceModel(sessionId, model);
  } catch (err) {
    if (isMigrationMissing(err)) return;
    log.error(
      { err, component: 'session_config_record', sessionId },
      'session config record: the vendor-reported voice model could not be stored',
    );
  }
}
