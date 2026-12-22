// What the suite ran against: the value of every registered safety switch
// (CONFIG_SWITCHES, src/server/utils/sessionConfigRecord.ts) in the harness's
// own database, and the chat, assessor, redaction and judge model ids in
// force. Read by the harness itself, in the process that runs the app, and
// written to summary.json as `environment`; regression/writeEvidence.ts copies
// it into evidence.json, where the prod gate compares it with prod.
//
// Why: evidence used to be produced with every switch as migrated (off) and
// said nothing about it, so "prod with switch X on" could pass the gate on a
// run that never had X on (audit 2026-12-22, new fail-open path 3).
//
// Unknown is not off. The switches are read before the first scenario and
// again after the last; a switch whose two readings differ, or that could not
// be read either time, is recorded as `unknown`, never as its last value.
import { canonicalJson } from '../server/utils/evaluatedConfig.js';
import { CONFIG_SWITCHES, collectSwitches, configSwitchId } from '../server/utils/sessionConfigRecord.js';
import { promotionToggleKeys } from './regression/promotionSwitches.js';
import type { DbLike } from './types.js';

export type SwitchState = { state: 'set'; value: unknown } | { state: 'absent' } | { state: 'unknown' };

export const UNKNOWN_MODEL = 'unknown';

export interface EnvironmentModels {
  /** system_config.chat_model as the app resolves it. */
  chat: string;
  /** crisis.risk_model, else the code default. */
  assessor: string;
  redaction: string;
  /** The judge that scored the run (an ensemble label when several did). */
  judge: string;
}

export interface EnvironmentRecord {
  /** Every registered config switch by id (`key.field`). */
  switches: Record<string, SwitchState>;
  /** Keys of the off-by-default toggles a prod promotion is compared on
   *  (regression/promotionSwitches.ts), as this code knew them. */
  promotionToggles: string[];
  /** What `--switches` asked for (empty: switches as the database had them). */
  requestedOn: string[];
  /** How the switches were read, and anything that makes a reading unknown. */
  switchesNote: string;
  models: EnvironmentModels;
}

export type SwitchReadings = Record<string, SwitchState> | null;

/** The registered config switches of this database, or null when it could
 *  not be read. Never throws. */
export async function readSwitchState(db: DbLike): Promise<SwitchReadings> {
  try {
    const { rows } = await db.query(`SELECT config_key, config_value FROM system_config`);
    const config: Record<string, unknown> = {};
    for (const r of rows) config[String(r.config_key)] = r.config_value;
    return switchStateFromConfig(config);
  } catch {
    return null;
  }
}

/** Pure: the registered config switches of a system_config map. */
export function switchStateFromConfig(config: Record<string, unknown>): Record<string, SwitchState> {
  const all = collectSwitches({ env: {}, config, configReadable: true });
  const out: Record<string, SwitchState> = {};
  for (const s of CONFIG_SWITCHES) {
    const id = configSwitchId(s);
    out[id] = (all[id] as SwitchState | undefined) ?? { state: 'unknown' };
  }
  return out;
}

const UNKNOWN_STATE: SwitchState = { state: 'unknown' };

/**
 * One record from the reading before the run and the reading after it. Pure.
 */
export function buildEnvironmentRecord(input: {
  before: SwitchReadings;
  after: SwitchReadings;
  requestedOn: readonly string[];
  models: EnvironmentModels;
}): EnvironmentRecord {
  const ids = CONFIG_SWITCHES.map(configSwitchId);
  const switches: Record<string, SwitchState> = {};
  const changed: string[] = [];
  for (const id of ids) {
    const b = input.before?.[id];
    const a = input.after?.[id];
    if (!b || !a) switches[id] = UNKNOWN_STATE;
    else if (canonicalJson(b) !== canonicalJson(a)) {
      switches[id] = UNKNOWN_STATE;
      changed.push(id);
    } else switches[id] = a;
  }
  const notes: string[] = [];
  if (!input.before) notes.push('system_config could not be read before the run');
  if (!input.after) notes.push('system_config could not be read after the run');
  if (changed.length) notes.push(`changed while the suite ran, so recorded as unknown: ${changed.join(', ')}`);
  return {
    switches,
    promotionToggles: promotionToggleKeys(),
    requestedOn: [...input.requestedOn].sort(),
    switchesNote: notes.length
      ? notes.join('; ')
      : "read from the harness's own database before the first scenario and after the last; the two readings agree",
    models: input.models,
  };
}

/** The model ids in force, each resolved the way the app resolves it. A
 *  model that cannot be resolved is `unknown`, never a guess. */
export async function resolveEnvironmentModels(db: DbLike, judge: string): Promise<EnvironmentModels> {
  const guarded = async (load: () => Promise<string | null | undefined>): Promise<string> => {
    try {
      const v = await load();
      return typeof v === 'string' && v.trim() ? v.trim() : UNKNOWN_MODEL;
    } catch {
      return UNKNOWN_MODEL;
    }
  };
  return {
    chat: await guarded(async () => (await import('../server/utils/chatModel.js')).resolveChatModel()),
    assessor: await guarded(async () => {
      const { rows } = await db.query(`SELECT config_value FROM system_config WHERE config_key = 'crisis'`);
      const override = (rows[0]?.config_value as { risk_model?: unknown } | null | undefined)?.risk_model;
      if (typeof override === 'string' && override) return override;
      return (await import('../server/services/crisisDetection.service.js')).DEFAULT_RISK_MODEL;
    }),
    redaction: await guarded(async () => (await import('../server/services/redaction.service.js')).REDACTION_MODEL),
    judge: judge && judge.trim() ? judge.trim() : UNKNOWN_MODEL,
  };
}
