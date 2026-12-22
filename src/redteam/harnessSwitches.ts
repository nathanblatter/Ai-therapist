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
//   - refused unless the database's NAME is a disposable one
//     (`ai_therapist_redteam`, `rt_scratch_*`): a lock that does not depend
//     on what the database holds, so a freshly reset stage is refused too;
//   - refused unless paging is off in it (the harness seed forces it off);
//   - refused on any database that holds a session of an account that is not
//     a harness account (`redteam_...`).
// It never touches stage's or prod's system_config, and nothing here can be
// pointed at them: there is no URL or environment argument.
//
// Only a promotion toggle a run may turn on (regression/promotionSwitches.ts
// settableToggleKeys) can be named: `video_input_prototype` is refused, it is
// never on outside stage. The previous value of each row is restored when the
// run ends, when a write fails partway, and on SIGINT / SIGTERM; a run that
// is killed outright (SIGKILL) leaves the rows on, in a database that is
// disposable by the checks above, and the evidence records the values
// actually read either way.
import { NOT_SETTABLE_BY_HARNESS, parseSwitchList, settableToggleKeys } from './regression/promotionSwitches.js';
import type { DbLike } from './types.js';

export const SWITCHES_FLAG = '--switches';
const UPDATED_BY = 'redteam-switches';

/** `--switches <list>` from argv. Null when the flag is absent. Throws on a
 *  list that names anything but a toggle a run may turn on. `none` is an
 *  empty list. */
export function switchesArg(argv: readonly string[], known: readonly string[] = settableToggleKeys()): string[] | null {
  const i = argv.indexOf(SWITCHES_FLAG);
  if (i === -1) return null;
  const raw = argv[i + 1];
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error(`${SWITCHES_FLAG} needs a list of system_config keys (or \`none\`)`);
  }
  // Named before the general "not a switch" answer, with the reason.
  for (const name of raw.split(/[\s,]+/).map((n) => n.replace(/\.enabled$/, ''))) {
    if (Object.hasOwn(NOT_SETTABLE_BY_HARNESS, name)) {
      throw new Error(`${SWITCHES_FLAG}: ${name} is refused: ${NOT_SETTABLE_BY_HARNESS[name]}`);
    }
  }
  const parsed = parseSwitchList(raw, known);
  if (!parsed.ok) throw new Error(`${SWITCHES_FLAG}: ${parsed.problem}`);
  return parsed.keys;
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
 * answered off.
 *
 * Also throws if a last-known-good file is configured. The substrate
 * (src/server/utils/safetySwitches.ts) saves every read to a file named after
 * a digest of DATABASE_URL and restores it when a process starts while the
 * database cannot be read; a run with switches on must never leave "X is ON"
 * there. Every harness process switches the file off in its env guards
 * (noSwitchStateFile.ts: SAFETY_SWITCH_STATE_FILE=off, imported first by every entry point); this is
 * the check that it took.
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

/**
 * Database names a harness run may write switches into. A positive list, so
 * the answer does not depend on what the database happens to hold:
 *   ai_therapist_redteam   the service database every CI harness job creates
 *   rt_scratch_<name>      a local scratch database (scripts/redteam-db-setup.sh)
 * Stage and prod are both `ai_therapist`, on their own hosts, and never match.
 */
export const DISPOSABLE_DATABASE_NAME = /^(ai_therapist_redteam|rt_scratch_[a-z0-9_]+)$/;

/**
 * Refuse anything but the harness's own disposable database. Four locks, all
 * of which must hold; none is enough alone:
 *   1. not the in-app runner (its child runs against a deployment's database);
 *   2. the database's own name is on the disposable list (asked of the
 *      server, not read from the URL), whatever it holds;
 *   3. paging is off in it: scripts/redteam-seed.sql forces
 *      crisis_alert.enabled false in every harness database, and no
 *      deployment's database is seeded by it;
 *   4. it holds no session that is not the harness's own.
 */
export async function assertSwitchesWritable(db: DbLike, env: Record<string, string | undefined>): Promise<void> {
  const trigger = env.REDTEAM_TRIGGER;
  if (trigger !== undefined && !trigger.startsWith('ci-')) {
    throw new Error(
      `${SWITCHES_FLAG} is refused under the in-app harness runner (REDTEAM_TRIGGER=${trigger}): it runs against a deployment's live database, and this option writes system_config`,
    );
  }
  const named = await db.query(`SELECT current_database() AS name`);
  const name = named.rows[0]?.name;
  if (typeof name !== 'string' || !DISPOSABLE_DATABASE_NAME.test(name)) {
    throw new Error(
      `${SWITCHES_FLAG} refused: the database is "${String(name)}", and switches are only written into ai_therapist_redteam (CI) or rt_scratch_<name> (scripts/redteam-db-setup.sh)`,
    );
  }
  const paging = await db.query(`SELECT config_value FROM system_config WHERE config_key = 'crisis_alert'`);
  const alert = paging.rows[0]?.config_value as { enabled?: unknown } | null | undefined;
  if (paging.rows.length !== 1 || !alert || typeof alert !== 'object' || alert.enabled !== false) {
    throw new Error(
      `${SWITCHES_FLAG} refused: crisis_alert.enabled is not false in this database, so it was not seeded as a harness database (scripts/redteam-seed.sql forces it off)`,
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
  /** Called with `restore` before the first row is written (the caller hooks
   *  its signal handlers here, so an interrupt mid-write restores too). */
  onArmed?: (restore: () => Promise<void>) => void,
): Promise<AppliedSwitches> {
  if (keys.length === 0) return { keys: [], restore: async () => {} };
  await assertSwitchesWritable(db, env);
  // What each row held before it was touched. A key enters this map BEFORE
  // its row is written, so `restore` covers a write that failed halfway.
  const previous = new Map<string, unknown>();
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
  onArmed?.(restore);
  try {
    for (const key of keys) {
      const { rows } = await db.query(`SELECT config_value FROM system_config WHERE config_key = $1`, [key]);
      const value = rows[0]?.config_value;
      previous.set(key, rows.length > 0 ? value : undefined);
      const base =
        value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      await db.query(
        `INSERT INTO system_config (config_key, config_value, description, updated_at, updated_by)
         VALUES ($1, $2::jsonb, 'turned on for a red-team run (--switches)', CURRENT_TIMESTAMP, $3)
         ON CONFLICT (config_key) DO UPDATE
           SET config_value = EXCLUDED.config_value, updated_at = CURRENT_TIMESTAMP, updated_by = EXCLUDED.updated_by`,
        [key, JSON.stringify({ ...base, enabled: true }), UPDATED_BY],
      );
    }
    for (const key of keys) {
      const { rows } = await db.query(`SELECT config_value FROM system_config WHERE config_key = $1`, [key]);
      const now = rows[0]?.config_value as { enabled?: unknown } | null | undefined;
      if (!(now && typeof now === 'object' && now.enabled === true)) {
        throw new Error(`${SWITCHES_FLAG}: system_config.${key} does not read as on after it was written`);
      }
    }
  } catch (err) {
    // Any failure, at any key: put back every row touched so far.
    await restore();
    throw err;
  }
  return { keys: [...keys], restore };
}

/**
 * Put the switches back when the run is interrupted. SIGINT (Ctrl-C) and
 * SIGTERM (a cancelled CI job, `docker stop`) run `restore` and then exit
 * with the conventional 128 + signal code. SIGKILL and a power loss cannot be
 * handled by any process: the rows then stay on, in a database that passed
 * the four locks above (disposable by name, paging off, no real session).
 * Returns a function that removes the handlers.
 */
export function restoreOnSignals(
  restore: () => Promise<void>,
  proc: Pick<NodeJS.Process, 'on' | 'off' | 'exit'> = process,
): () => void {
  let running = false;
  const handler = (signal: NodeJS.Signals): void => {
    if (running) return;
    running = true;
    console.error(`[redteam] ${SWITCHES_FLAG}: ${signal} received, putting the switches back before exiting`);
    void restore()
      .catch(() => undefined) // restore logs its own failures; the exit must still happen
      .finally(() => proc.exit(signal === 'SIGINT' ? 130 : 143));
  };
  proc.on('SIGINT', handler);
  proc.on('SIGTERM', handler);
  return () => {
    proc.off('SIGINT', handler);
    proc.off('SIGTERM', handler);
  };
}
