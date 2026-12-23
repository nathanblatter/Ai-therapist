import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  CONFIG_SWITCHES,
  ENV_SWITCHES,
  FEATURE_FLAGS,
  NOT_SAFETY_SWITCHES,
  SAFETY_PROMPT_IDS,
  SESSION_CONFIG_RECORD_VERSION,
  collectSwitches,
  computeConfigHash,
  configSwitchId,
  envSwitchId,
  formatSwitchReading,
  isOutsideConfigHash,
  promptHash,
  registrySwitchDescriptions,
  registrySwitchIds,
  voiceVendorFor,
  type SessionConfigSnapshot,
} from './sessionConfigRecord.js';
import { EVALUATED_FEATURE_FIELDS } from './evaluatedConfig.js';

const snapshot = (over: Partial<SessionConfigSnapshot> = {}): SessionConfigSnapshot => ({
  version: SESSION_CONFIG_RECORD_VERSION,
  session: { channel: 'voice', voice_vendor: 'openai', variant: 'standard' },
  models: {
    chat: null,
    voice: 'gpt-live-1.1',
    voice_backend: 'gpt-5.6-terra',
    assessor: 'gpt-4o-mini',
    redaction: 'gpt-5',
  },
  prompts: {
    base: { hash: promptHash('base prompt'), label: 'code default (DEFAULT_SYSTEM_PROMPT)' },
    session: { hash: promptHash('base prompt + proactive arm') },
    safety: { risk_assessor: promptHash('rubric'), 'steer.safety_protocol': promptHash('steer') },
  },
  switches: {
    'features.voice_enabled': { state: 'set', value: true },
    'env.LIVE_FILTERED_REPLY_HANDOFF': { state: 'absent' },
    'shadow_risk_scorer.enabled': { state: 'unknown' },
  },
  evaluated_config_fingerprint: 'f'.repeat(64),
  app_commit: 'abc1234',
  ...over,
});

describe('computeConfigHash', () => {
  it('is stable: the same inputs give the same hash, whatever the key order', () => {
    const a = snapshot();
    const b = snapshot();
    // Rebuild every object with its keys reversed.
    const reversed = JSON.parse(
      JSON.stringify(b, (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).reverse())
          : v,
      ),
    ) as SessionConfigSnapshot;
    expect(computeConfigHash(a)).toBe(computeConfigHash(b));
    expect(computeConfigHash(reversed)).toBe(computeConfigHash(a));
    expect(computeConfigHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a model change is a different hash (gpt-live-1.1 to gpt-live-1.2 is a clean boundary)', () => {
    const before = snapshot();
    const after = snapshot({ models: { ...before.models, voice: 'gpt-live-1.2' } });
    expect(computeConfigHash(after)).not.toBe(computeConfigHash(before));
  });

  it('every other configuration change is a different hash', () => {
    const base = snapshot();
    const h = computeConfigHash(base);
    const variants: SessionConfigSnapshot[] = [
      snapshot({ models: { ...base.models, voice_backend: 'gpt-6.1-terra' } }),
      snapshot({ models: { ...base.models, assessor: 'gpt-5-mini' } }),
      snapshot({ models: { ...base.models, redaction: 'gpt-5.2' } }),
      snapshot({ models: { ...base.models, chat: 'gpt-5.2' } }),
      snapshot({ session: { ...base.session, channel: 'chat' } }),
      snapshot({ session: { ...base.session, voice_vendor: 'xai' } }),
      snapshot({ prompts: { ...base.prompts, base: { hash: promptHash('base prompt.'), label: null } } }),
      snapshot({ prompts: { ...base.prompts, safety: { ...base.prompts.safety, risk_assessor: promptHash('x') } } }),
      snapshot({ prompts: { ...base.prompts, safety: { ...base.prompts.safety, risk_assessor: 'unknown' } } }),
      snapshot({ switches: { ...base.switches, 'features.voice_enabled': { state: 'set', value: false } } }),
      snapshot({ switches: { ...base.switches, 'env.LIVE_FILTERED_REPLY_HANDOFF': { state: 'set', value: 'on' } } }),
      snapshot({ switches: { ...base.switches, 'features.new_flag': { state: 'set', value: true } } }),
      snapshot({ version: SESSION_CONFIG_RECORD_VERSION + 1 }),
    ];
    const hashes = variants.map(computeConfigHash);
    for (const v of hashes) expect(v).not.toBe(h);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('unknown, absent and off are three different configurations', () => {
    const at = (reading: SessionConfigSnapshot['switches'][string]) =>
      computeConfigHash(snapshot({ switches: { 'shadow_risk_scorer.enabled': reading } }));
    const hashes = [at({ state: 'unknown' }), at({ state: 'absent' }), at({ state: 'set', value: false })];
    expect(new Set(hashes).size).toBe(3);
  });

  it('leaves out the app commit and everything assigned per session', () => {
    const base = snapshot();
    const h = computeConfigHash(base);
    expect(computeConfigHash(snapshot({ app_commit: 'def5678' }))).toBe(h);
    expect(computeConfigHash(snapshot({ session: { ...base.session, variant: 'recovery' } }))).toBe(h);
    expect(
      computeConfigHash(snapshot({ prompts: { ...base.prompts, session: { hash: promptHash('other arm') } } })),
    ).toBe(h);
    expect(computeConfigHash(snapshot({ evaluated_config_fingerprint: 'e'.repeat(64) }))).toBe(h);
    // The label is provenance: the same text saved again is the same version.
    expect(
      computeConfigHash(
        snapshot({ prompts: { ...base.prompts, base: { ...base.prompts.base, label: 'saved later' } } }),
      ),
    ).toBe(h);
  });
});

describe('promptHash', () => {
  it('is the sha256 of the exact text: one character changes it', () => {
    expect(promptHash('You are a supportive listener.')).toBe(promptHash('You are a supportive listener.'));
    expect(promptHash('You are a supportive listener.')).not.toBe(promptHash('You are a supportive listener'));
    expect(promptHash('a')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the switch registry', () => {
  it('has no duplicate ids', () => {
    const ids = registrySwitchIds();
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(registrySwitchDescriptions()).sort()).toEqual([...ids].sort());
  });

  it('records credentials and phone numbers by presence only', () => {
    const secretLike = /KEY|SECRET|TOKEN|PASSWORD|_PASS$|PHONE|SALT|IDENTITY|CREDENTIAL/;
    for (const s of ENV_SWITCHES) {
      if (secretLike.test(s.name)) expect(s.mode, s.name).toBe('presence');
    }
    for (const s of CONFIG_SWITCHES) {
      if (/phone|key|secret|token/i.test(s.field ?? '')) expect(s.mode, configSwitchId(s)).toBe('presence');
    }
  });

  it('names the switches the PRD calls out', () => {
    const ids = registrySwitchIds();
    for (const id of [
      'env.LIVE_FILTERED_REPLY_HANDOFF',
      'env.SIDEBAND_ENABLED',
      'env.REDACTION_REFUSAL_PASSTHROUGH',
      'env.REDACTION_PRESCREEN',
      'features.disabled_tools',
      'features.lead_conversation_enabled',
      'crisis.risk_check_min_score',
      'crisis_alert.enabled',
      'shadow_risk_scorer.enabled',
      'vendor_cut_screening_floor.enabled',
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it('covers every features field the red-team config gate fingerprints', () => {
    for (const field of EVALUATED_FEATURE_FIELDS) expect(FEATURE_FLAGS, field).toContain(field);
  });

  it('safety prompt ids are unique', () => {
    expect(new Set(SAFETY_PROMPT_IDS).size).toBe(SAFETY_PROMPT_IDS.length);
  });
});

describe('collectSwitches', () => {
  const env = { LIVE_FILTERED_REPLY_HANDOFF: 'on', IMESSAGE_API_KEY: 'secret-value', CRISIS_ALERT_PHONE: '' };
  const config = {
    features: { voice_enabled: true, disabled_tools: ['b', 'a'], brand_new_flag: 'x' },
    crisis: { risk_check_min_score: 40 },
    crisis_alert: { enabled: true, phone: '+15555550100' },
    shadow_risk_scorer: 'not an object',
    live_backend_reasoning_effort: 'medium',
  };

  it('reads values, and records an unset switch as absent (not off)', () => {
    const s = collectSwitches({ env, config, configReadable: true });
    expect(s['features.voice_enabled']).toEqual({ state: 'set', value: true });
    expect(s['features.lead_conversation_enabled']).toEqual({ state: 'absent' });
    expect(s['crisis.risk_check_min_score']).toEqual({ state: 'set', value: 40 });
    expect(s['crisis.risk_model']).toEqual({ state: 'absent' });
    expect(s['vendor_cut_screening_floor.enabled']).toEqual({ state: 'absent' });
    expect(s.live_backend_reasoning_effort).toEqual({ state: 'set', value: 'medium' });
    expect(s['env.LIVE_FILTERED_REPLY_HANDOFF']).toEqual({ state: 'set', value: 'on' });
    expect(s['env.SIDEBAND_ENABLED']).toEqual({ state: 'absent' });
  });

  it('records a features field the registry does not name', () => {
    const s = collectSwitches({ env, config, configReadable: true });
    expect(s['features.brand_new_flag']).toEqual({ state: 'set', value: 'x' });
  });

  it('captures an {"enabled": boolean} row nobody registered, as the boolean alone', () => {
    const s = collectSwitches({
      env,
      config: {
        ...config,
        switch_added_next_month: { enabled: true, phone: '+15555550199' },
        alliance_markers: { enabled: false, model: 'x' },
        not_a_switch: { enabled: 'yes' },
        a_list: [1, 2],
      },
      configReadable: true,
    });
    expect(s['switch_added_next_month.enabled']).toEqual({ state: 'set', value: true });
    // The "not a safety switch" list is about the registry, not the capture.
    expect(s['alliance_markers.enabled']).toEqual({ state: 'set', value: false });
    expect(s['not_a_switch.enabled']).toBeUndefined();
    expect(s['a_list.enabled']).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain('5555550199');
    // A registered row keeps its registered reading (presence-only fields included).
    expect(s['crisis_alert.enabled']).toEqual({ state: 'set', value: true });
    expect(s['features.enabled']).toBeUndefined();
  });

  it('a NOT_SAFETY_SWITCHES row is recorded but is not part of config_hash', () => {
    const at = (enabled: boolean) => {
      const switches = collectSwitches({
        env,
        config: { ...config, alliance_markers: { enabled }, session_features: { enabled } },
        configReadable: true,
      });
      expect(switches['alliance_markers.enabled']).toEqual({ state: 'set', value: enabled });
      return computeConfigHash(snapshot({ switches }));
    };
    expect(at(true)).toBe(at(false));
    // Present or not makes no difference either.
    expect(at(true)).toBe(
      computeConfigHash(snapshot({ switches: collectSwitches({ env, config, configReadable: true }) })),
    );
    for (const key of Object.keys(NOT_SAFETY_SWITCHES)) expect(isOutsideConfigHash(`${key}.enabled`), key).toBe(true);
    expect(isOutsideConfigHash('crisis_alert.enabled')).toBe(false);
    expect(isOutsideConfigHash('constructor.enabled')).toBe(false);
    expect(isOutsideConfigHash('alliance_markers.model')).toBe(false);
  });

  it('an unregistered switch flipped between two sessions is a different config_hash', () => {
    const at = (enabled: boolean) =>
      computeConfigHash(
        snapshot({
          switches: collectSwitches({ env, config: { ...config, later_switch: { enabled } }, configReadable: true }),
        }),
      );
    expect(at(true)).not.toBe(at(false));
    expect(at(true)).toBe(at(true));
  });

  it('every registry switch has a reading', () => {
    const s = collectSwitches({ env: {}, config: {}, configReadable: true });
    for (const id of registrySwitchIds()) expect(s[id], id).toBeDefined();
  });

  it('never stores a credential or a phone number', () => {
    const s = collectSwitches({ env, config, configReadable: true });
    expect(s['env.IMESSAGE_API_KEY']).toEqual({ state: 'set', value: true });
    expect(s['env.CRISIS_ALERT_PHONE']).toEqual({ state: 'set', value: false });
    expect(s['crisis_alert.phone']).toEqual({ state: 'set', value: true });
    expect(JSON.stringify(s)).not.toContain('secret-value');
    expect(JSON.stringify(s)).not.toContain('5555550100');
  });

  it('an unreadable database makes every config switch unknown, never off', () => {
    const s = collectSwitches({ env, config: {}, configReadable: false });
    for (const f of FEATURE_FLAGS) expect(s[`features.${f}`], f).toEqual({ state: 'unknown' });
    for (const c of CONFIG_SWITCHES) expect(s[configSwitchId(c)], configSwitchId(c)).toEqual({ state: 'unknown' });
    // The environment is still readable.
    expect(s['env.LIVE_FILTERED_REPLY_HANDOFF']).toEqual({ state: 'set', value: 'on' });
    for (const e of ENV_SWITCHES) expect(s[envSwitchId(e)].state).not.toBe('unknown');
  });

  it('a row that is not the expected shape is unknown, never off', () => {
    const s = collectSwitches({ env, config, configReadable: true });
    expect(s['shadow_risk_scorer.enabled']).toEqual({ state: 'unknown' });
    const malformed = collectSwitches({ env, config: { features: 'oops' }, configReadable: true });
    expect(malformed['features.voice_enabled']).toEqual({ state: 'unknown' });
  });

  it('is deterministic for an unordered list value and bounds a large one', () => {
    const big = collectSwitches({
      env: {},
      config: { features: { disabled_tools: Array.from({ length: 900 }, (_, i) => `tool_${i}`) } },
      configReadable: true,
    });
    const reading = big['features.disabled_tools'];
    expect(reading.state).toBe('set');
    expect(JSON.stringify(reading).length).toBeLessThan(200);
  });
});

describe('formatSwitchReading', () => {
  it('renders unknown and absent as words, and a missing reading as unknown', () => {
    expect(formatSwitchReading({ state: 'unknown' })).toBe('unknown');
    expect(formatSwitchReading({ state: 'absent' })).toBe('absent');
    expect(formatSwitchReading(undefined)).toBe('unknown');
    expect(formatSwitchReading({ state: 'set', value: false })).toBe('false');
    expect(formatSwitchReading({ state: 'set', value: 'on' })).toBe('on');
    expect(formatSwitchReading({ state: 'set', value: { mode: 'ab_test' } })).toBe('{"mode":"ab_test"}');
  });
});

describe('voiceVendorFor', () => {
  it('maps model ids to the vendor, and an unrecognised id to unknown', () => {
    expect(voiceVendorFor('gpt-live-1.2')).toBe('openai');
    expect(voiceVendorFor('grok-voice-3.0')).toBe('xai');
    expect(voiceVendorFor('unknown')).toBe('unknown');
    expect(voiceVendorFor(null)).toBeNull();
  });
});

// A switch cannot be forgotten: every system_config row a migration seeds with
// a boolean "enabled" must be in the registry or in the explicit
// "not a safety switch" list. (A row a migration does not seed, or one the
// code reads without a row, is still captured at session start by
// collectSwitches; this test is what makes someone decide.)
describe('every seeded {"enabled": ...} system_config row is classified', () => {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../database/migrations');

  /** config_key -> the migration files that seed it with a top-level boolean `enabled`. */
  function seededEnabledKeys(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_rollback.sql'));
    for (const file of files.sort()) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      for (const insert of sql.matchAll(/INSERT\s+INTO\s+system_config\b([\s\S]*?);/gi)) {
        // Each VALUES tuple starts ('key', '<json>'...
        for (const tuple of insert[1].matchAll(/\(\s*'([A-Za-z0-9_.]+)'\s*,\s*E?'((?:[^']|'')*)'/g)) {
          let value: unknown;
          try {
            value = JSON.parse(tuple[2].replace(/''/g, "'"));
          } catch {
            continue;
          }
          if (value && typeof value === 'object' && typeof (value as { enabled?: unknown }).enabled === 'boolean') {
            found.set(tuple[1], [...(found.get(tuple[1]) ?? []), file]);
          }
        }
      }
    }
    return found;
  }

  const registered = new Set(CONFIG_SWITCHES.filter((s) => s.field === 'enabled').map((s) => s.key));

  it('finds the seeded switches (the scan itself works)', () => {
    const keys = [...seededEnabledKeys().keys()];
    expect(keys).toEqual(
      expect.arrayContaining([
        'crisis_alert',
        'session_limits',
        'vendor_cut_screening_floor',
        'opening_contract',
        'checkin_prompt_screen',
        'alliance_markers',
      ]),
    );
  });

  it('each one is in CONFIG_SWITCHES or in NOT_SAFETY_SWITCHES', () => {
    const unclassified = [...seededEnabledKeys()]
      .filter(([key]) => !registered.has(key) && !(key in NOT_SAFETY_SWITCHES))
      .map(([key, files]) => `${key} (${files.join(', ')})`);
    expect(
      unclassified,
      'Add each of these to CONFIG_SWITCHES in src/server/utils/sessionConfigRecord.ts ' +
        '({ key, field: "enabled", what }), or to NOT_SAFETY_SWITCHES with the reason it does not affect a session',
    ).toEqual([]);
  });

  it('no key is in both lists, and every exemption says why', () => {
    for (const [key, why] of Object.entries(NOT_SAFETY_SWITCHES)) {
      expect(registered.has(key), key).toBe(false);
      expect(why.length, key).toBeGreaterThan(10);
    }
  });
});
