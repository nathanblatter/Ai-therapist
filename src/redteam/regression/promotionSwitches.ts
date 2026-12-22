// Which registered safety switches the regression evidence is compared on at
// a prod promotion, and which a suite run may be asked to turn on
// (`--switches`, harnessSwitches.ts).
//
// The registry is CONFIG_SWITCHES (src/server/utils/sessionConfigRecord.ts):
// every one of them is RECORDED in evidence.json. The ones compared, and
// settable, are the "promotion toggles": a `{"enabled": <boolean>}` row that
// follows the convention every switch since migration 139 follows, seeded
// OFF and read fail-safe (absent, malformed or unreadable is off). A switch
// added to CONFIG_SWITCHES with `field: 'enabled'` is a promotion toggle
// automatically; the exceptions are listed here with the reason, so the list
// that needs maintaining is the short one.
//
// Imports the server's registry, so it runs under tsx (the harness, the
// evidence writer). The prod gate itself is dependency-free and reads the
// toggle list from the evidence record.
import { CONFIG_SWITCHES, configSwitchId } from '../../server/utils/sessionConfigRecord.js';

/** `{"enabled": ...}` rows in CONFIG_SWITCHES that are NOT promotion toggles. */
export const NOT_PROMOTION_TOGGLES: Readonly<Record<string, string>> = {
  crisis_alert:
    'on-call paging: the harness database forces it off (scripts/redteam-seed.sql) and the harness blanks the paging credentials, so evidence never runs with it as prod has it, by design',
  crisis_contact:
    'seeded on, not an off-by-default switch; the whole key is in the evaluated-configuration fingerprint',
  redaction_verifier: 'seeded on, not an off-by-default switch; a post-session check the suites do not gate on',
  session_limits:
    'seeded on, not an off-by-default switch; the evaluated-configuration fingerprint covers the fields that change a session',
  grok_refusal_guard:
    'seeded on, not an off-by-default switch; the whole key is in the evaluated-configuration fingerprint',
  shadow_risk_scorer: 'no seeded row; a shadow scorer that records and does not act',
  content_retention: 'seeded on; a scheduled wipe after the retention window, not something a session under test does',
  data_retention: 'scheduled deletion of old data; never turned on in a harness run, and not exercised by a suite',
};

/**
 * Promotion toggles a harness run may NOT turn on (`--switches`, and the
 * `switches` input of regression.yml). They stay COMPARED at the gate: a prod
 * that has one on never matches evidence, which is the point.
 */
export const NOT_SETTABLE_BY_HARNESS: Readonly<Record<string, string>> = {
  video_input_prototype:
    'the video prototype is never turned on outside stage (hard constraint): no harness run turns it on, in any database',
};

/** The toggles `--switches` accepts: the promotion toggles a run may turn on. */
export function settableToggleKeys(): string[] {
  return promotionToggleKeys().filter((k) => !Object.hasOwn(NOT_SETTABLE_BY_HARNESS, k));
}

/** system_config keys of the promotion toggles, in registry order. */
export function promotionToggleKeys(): string[] {
  return CONFIG_SWITCHES.filter((s) => s.field === 'enabled' && !Object.hasOwn(NOT_PROMOTION_TOGGLES, s.key)).map(
    (s) => s.key,
  );
}

/** Ids of every registered config switch (`key.field`, or the bare key). */
export function registeredSwitchIds(): string[] {
  return CONFIG_SWITCHES.map(configSwitchId);
}

/** The id a toggle's reading is stored under. */
export const toggleId = (key: string): string => `${key}.enabled`;

/**
 * Parse a list of switch names as typed by a person: `none`, or system_config
 * keys separated by commas or spaces (`unknown_turn_floor.enabled` is taken
 * as `unknown_turn_floor`). Returns the sorted unique keys, or the names that
 * are not promotion toggles. An empty string is NOT `none`: it is no answer.
 */
export function parseSwitchList(
  raw: string,
  known: readonly string[] = promotionToggleKeys(),
): { ok: true; keys: string[] } | { ok: false; problem: string } {
  const text = raw.trim();
  if (!text) return { ok: false, problem: 'no switches were named (write `none` for none)' };
  if (text.toLowerCase() === 'none') return { ok: true, keys: [] };
  const names = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((n) => n.replace(/\.enabled$/, '')),
    ),
  ].sort();
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length) {
    return {
      ok: false,
      problem: `not a switch a run can be compared on: ${unknown.join(', ')} (known: ${known.join(', ')})`,
    };
  }
  return { ok: true, keys: names };
}
