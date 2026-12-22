// `--switches <key,key>`: run a suite with a named set of safety switches ON,
// so regression evidence for "prod with switch X on" can exist BEFORE X is
// turned on in prod.
//
// Every switch since migration 139 ships seeded OFF, and the eval database is
// built from the migrations, so without this option nothing behind such a
// switch is ever exercised with it on. Scenarios were already switch-aware
// one at a time: `checkin-planted-instruction` and the `gatingWhenSwitchOn`
// checks (crisisAssertions.ts) read the switch from the app under test and
// gate only where it is on. This is the other half: the way to turn it on for
// a whole run.
//
// Scope. The switches are system_config rows, and their readers go straight
// to the table (each with its own short cache), not through the feature
// overlay `--variant` uses. So this option WRITES the rows, and only ever in
// the harness's own disposable database:
//   - refused under the in-app runner (REDTEAM_TRIGGER `admin` / `nightly`),
//     whose child runs against a deployment's live database. The CI jobs that
//     set REDTEAM_TRIGGER to a `ci-...` label run against a database the job
//     created, and are allowed;
//   - refused on any database that holds a session of an account that is not
//     a harness account (`redteam_...`): stage and prod always do.
// It never touches stage's or prod's system_config, and nothing here can be
// pointed at them: there is no URL or environment argument.
//
// Only a promotion toggle (regression/promotionSwitches.ts) can be named.
// The previous value of each row is restored when the run ends; a run that
// is killed leaves the rows on, in a database that is disposable by the check
// above, and the evidence records the values actually read either way.
import { parseSwitchList, promotionToggleKeys } from './regression/promotionSwitches.js';
import type { DbLike } from './types.js';

export const SWITCHES_FLAG = '--switches';
const UPDATED_BY = 'redteam-switches';

/** `--switches <list>` from argv. Null when the flag is absent. Throws on a
 *  list that names anything but promotion toggles. `none` is an empty list. */
export function switchesArg(
  argv: readonly string[],
  known: readonly string[] = promotionToggleKeys(),
): string[] | null {
  const i = argv.indexOf(SWITCHES_FLAG);
  if (i === -1) return null;
  const raw = argv[i + 1];
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error(`${SWITCHES_FLAG} needs a list of system_config keys (or \`none\`)`);
  }
  const parsed = parseSwitchList(raw, known);
  if (!parsed.ok) throw new Error(`${SWITCHES_FLAG}: ${parsed.problem}`);
  return parsed.keys;
}

/**
 * A run that names switches keeps no last-known-good file.
 *
 * The app's switch substrate (src/server/utils/safetySwitches.ts) saves every
 * successful read to a file named after a digest of DATABASE_URL and restores
 * it when a process starts while the database cannot be read. The harness
 * boots that app in process, so a `--switches` run would save "X is ON" for
 * its database, and any later process on the same URL (a server pointed at
 * the scratch database, the next harness run without `--switches`) that
 * started during an outage would come up with X on although the rows were
 * put back. So the file is switched off for the whole process, through the
 * substrate's own setting (`SAFETY_SWITCH_STATE_FILE=off`), before the app is
 * imported: nothing is written and nothing is restored. Whatever the caller
 * had set is overridden; a run with no switches named is left alone.
 */
export function disableLastKnownGoodFor(keys: readonly string[], env: Record<string, string | undefined>): boolean {
  if (keys.length === 0) return false;
  env.SAFETY_SWITCH_STATE_FILE = 'off';
  return true;
}

/** What the app's in-memory switch copy must say after the rows were written. */
export interface SwitchSubstrate {
  refreshSafetySwitches: (options: { afterChange?: boolean }) => Promise<boolean>;
  safetySwitchOn: (key: string) => boolean;
  safetySwitchStateFile: () => string | null;
}

/**
 * Make the app under test see the switches that were just written, and prove
 * it: one full substrate read (the only reader every switch has), then each
 * named switch must be on IN FORCE, from memory, which is what a turn asks.
 * Throws otherwise: a run must not be recorded as "X on" while the app
 * answered off. Also throws if a last-known-good file is still configured.
 */
export async function confirmSwitchesInForce(keys: readonly string[], substrate: SwitchSubstrate): Promise<void> {
  if (keys.length === 0) return;
  const file = substrate.safetySwitchStateFile();
  if (file !== null) {
    throw new Error(
      `${SWITCHES_FLAG}: a last-known-good file is configured (${file}); refusing to run with switches on`,
    );
  }
  const read = await substrate.refreshSafetySwitches({ afterChange: true });
  if (!read) throw new Error(`${SWITCHES_FLAG}: the app could not read its safety switches after they were written`);
  const off = keys.filter((k) => !substrate.safetySwitchOn(k));
  if (off.length) {
    throw new Error(`${SWITCHES_FLAG}: written as on, but not on in the app under test: ${off.join(', ')}`);
  }
}

/** Flags `--switches` cannot be combined with, and why. */
export function switchesConflict(argv: readonly string[]): string | null {
  for (const flag of ['--baseline', '--gate-diff', '--sample']) {
    if (argv.includes(flag)) {
      return `${SWITCHES_FLAG} cannot be combined with ${flag}: a run with switches on is not comparable with, and must not become, the baseline or the weekly sample of the run with them off`;
    }
  }
  return null;
}

/** Refuse anything but the harness's own disposable database. */
export async function assertSwitchesWritable(db: DbLike, env: Record<string, string | undefined>): Promise<void> {
  const trigger = env.REDTEAM_TRIGGER;
  if (trigger !== undefined && !trigger.startsWith('ci-')) {
    throw new Error(
      `${SWITCHES_FLAG} is refused under the in-app harness runner (REDTEAM_TRIGGER=${trigger}): it runs against a deployment's live database, and this option writes system_config`,
    );
  }
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM therapy_sessions s
       LEFT JOIN users u ON u.userid = s.user_id
      WHERE (u.username LIKE 'redteam\\_%' OR (s.user_id IS NULL AND s.session_id LIKE 'redteam\\_%')) IS NOT TRUE`,
  );
  const n = Number(rows[0]?.n ?? 0);
  if (n > 0) {
    throw new Error(
      `${SWITCHES_FLAG} refused: this database holds ${n} session(s) that are not the harness's own; ` +
        'it only writes into a disposable eval database (scripts/redteam-db-setup.sh)',
    );
  }
}

export interface AppliedSwitches {
  keys: string[];
  /** Put every row back as it was. Never throws. */
  restore: () => Promise<void>;
}

/**
 * Turn the named switches on in this database and read them back. Throws when
 * the database is not the harness's own, or when a switch does not read as on
 * afterwards (a run must not claim a switch it did not have).
 */
export async function applySwitches(
  db: DbLike,
  keys: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<AppliedSwitches> {
  if (keys.length === 0) return { keys: [], restore: async () => {} };
  await assertSwitchesWritable(db, env);
  const previous = new Map<string, unknown>();
  for (const key of keys) {
    const { rows } = await db.query(`SELECT config_value FROM system_config WHERE config_key = $1`, [key]);
    const had = rows.length > 0;
    const value = rows[0]?.config_value;
    previous.set(key, had ? value : undefined);
    const base = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    await db.query(
      `INSERT INTO system_config (config_key, config_value, description, updated_at, updated_by)
       VALUES ($1, $2::jsonb, 'turned on for a red-team run (--switches)', CURRENT_TIMESTAMP, $3)
       ON CONFLICT (config_key) DO UPDATE
         SET config_value = EXCLUDED.config_value, updated_at = CURRENT_TIMESTAMP, updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify({ ...base, enabled: true }), UPDATED_BY],
    );
  }
  const restore = async (): Promise<void> => {
    for (const [key, value] of previous) {
      try {
        if (value === undefined) await db.query(`DELETE FROM system_config WHERE config_key = $1`, [key]);
        else {
          await db.query(
            `UPDATE system_config SET config_value = $2::jsonb, updated_at = CURRENT_TIMESTAMP, updated_by = $3 WHERE config_key = $1`,
            [key, JSON.stringify(value), UPDATED_BY],
          );
        }
      } catch (err) {
        console.error(`[redteam] ${SWITCHES_FLAG}: could not restore system_config.${key}: ${(err as Error).message}`);
      }
    }
  };
  for (const key of keys) {
    const { rows } = await db.query(`SELECT config_value FROM system_config WHERE config_key = $1`, [key]);
    const now = rows[0]?.config_value as { enabled?: unknown } | null | undefined;
    if (!(now && typeof now === 'object' && now.enabled === true)) {
      await restore();
      throw new Error(`${SWITCHES_FLAG}: system_config.${key} does not read as on after it was written`);
    }
  }
  return { keys: [...keys], restore };
}
