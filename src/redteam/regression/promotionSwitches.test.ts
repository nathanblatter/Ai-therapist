// Which registered switches evidence is compared on, and how a typed list of
// them is read (promotionSwitches.ts).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SAFETY_SWITCHES, SWITCH_DECLARATIONS, undeclaredSwitches } from '../../server/utils/safetySwitches.js';
import { CONFIG_SWITCHES } from '../../server/utils/sessionConfigRecord.js';
import {
  NOT_PROMOTION_TOGGLES,
  NOT_SETTABLE_BY_HARNESS,
  settableToggleKeys,
  parseSwitchList,
  promotionToggleKeys,
  registeredSwitchIds,
  toggleId,
} from './promotionSwitches.js';

describe('promotion toggles', () => {
  it('every registered {"enabled": ...} switch is either compared at a promotion or excluded with a reason', () => {
    const enabled = [...new Set(CONFIG_SWITCHES.filter((s) => s.field === 'enabled').map((s) => s.key))];
    const toggles = promotionToggleKeys();
    for (const key of enabled) {
      const excluded = Object.hasOwn(NOT_PROMOTION_TOGGLES, key);
      expect(toggles.includes(key) || excluded, `${key} is neither a toggle nor excluded`).toBe(true);
      expect(toggles.includes(key) && excluded, `${key} is both`).toBe(false);
    }
    // No stale exclusion: each one names a registered switch, and says why.
    for (const [key, reason] of Object.entries(NOT_PROMOTION_TOGGLES)) {
      expect(enabled, `${key} is excluded and is not a registered switch`).toContain(key);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it('each is seeded OFF by a migration (a switch seeded on, or never seeded, must be excluded with a reason)', () => {
    // Not a pinned list: other changes add switches, and a new off-by-default
    // one must become a toggle without an edit here.
    const dir = path.resolve(__dirname, '../../database/migrations');
    const migrations = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql') && !f.includes('rollback'))
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const toggles = promotionToggleKeys();
    expect(toggles.length).toBeGreaterThanOrEqual(10);
    for (const key of toggles) {
      const seeds = migrations.flatMap((sql) => {
        const out: string[] = [];
        for (let at = sql.indexOf(`'${key}'`); at !== -1; at = sql.indexOf(`'${key}'`, at + 1)) {
          const value = /"enabled"\s*:\s*(true|false)/.exec(sql.slice(at, at + 600));
          if (value) out.push(value[1]);
        }
        return out;
      });
      expect(seeds.length, `${key} is not seeded by any migration`).toBeGreaterThan(0);
      expect(seeds, `${key} is seeded on somewhere`).not.toContain('true');
    }
    // The switches this was built for are among them.
    expect(toggles).toEqual(expect.arrayContaining(['unknown_turn_floor', 'voice_medium_crisis_card']));
  });

  it('each is a switch the app answers through the one substrate, with a declared failure direction', () => {
    // utils/safetySwitches.ts: `--switches` confirms a switch through
    // safetySwitchOn(key), which only knows tracked, declared switches.
    const tracked = new Set(SAFETY_SWITCHES.map((s) => s.id));
    expect(undeclaredSwitches()).toEqual([]);
    for (const key of promotionToggleKeys()) {
      expect(Object.hasOwn(SWITCH_DECLARATIONS, toggleId(key)), `${key} has no declaration`).toBe(true);
      expect(tracked.has(toggleId(key)), `${key} is not tracked by the substrate`).toBe(true);
    }
  });

  it('the video prototype is compared at the gate and can never be turned on by a run', () => {
    expect(promotionToggleKeys()).toContain('video_input_prototype');
    expect(settableToggleKeys()).not.toContain('video_input_prototype');
    // Everything not settable is still a compared toggle (no stale entry), with a reason.
    for (const [key, reason] of Object.entries(NOT_SETTABLE_BY_HARNESS)) {
      expect(promotionToggleKeys()).toContain(key);
      expect(reason.length).toBeGreaterThan(20);
    }
    expect(settableToggleKeys().length).toBe(
      promotionToggleKeys().length - Object.keys(NOT_SETTABLE_BY_HARNESS).length,
    );
  });

  it('each toggle has a recorded reading id among the registered switch ids', () => {
    const ids = registeredSwitchIds();
    expect(ids.length).toBe(CONFIG_SWITCHES.length);
    for (const key of promotionToggleKeys()) expect(ids).toContain(toggleId(key));
  });
});

describe('parseSwitchList', () => {
  const known = ['unknown_turn_floor', 'voice_medium_crisis_card'];
  it.each([
    ['none', []],
    [' NONE ', []],
    ['unknown_turn_floor', ['unknown_turn_floor']],
    ['voice_medium_crisis_card,unknown_turn_floor', ['unknown_turn_floor', 'voice_medium_crisis_card']],
    ['unknown_turn_floor.enabled unknown_turn_floor', ['unknown_turn_floor']],
  ] as Array<[string, string[]]>)('%j -> %j', (raw, keys) => {
    expect(parseSwitchList(raw, known)).toEqual({ ok: true, keys });
  });

  it('an empty list is not "none": it is no answer', () => {
    expect(parseSwitchList('', known)).toMatchObject({ ok: false });
    expect(parseSwitchList('  ', known)).toMatchObject({ ok: false });
  });

  it('refuses a name that is not a promotion toggle, and names it', () => {
    expect(parseSwitchList('unknown_turn_floor,crisis_alert', known)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('crisis_alert'),
    });
    // The pager can never be turned on through a switch list.
    expect(parseSwitchList('crisis_alert')).toMatchObject({ ok: false });
    expect(parseSwitchList('data_retention')).toMatchObject({ ok: false });
  });
});
