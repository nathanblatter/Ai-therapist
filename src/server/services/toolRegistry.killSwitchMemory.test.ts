// The tool kill switch (features.disabled_tools) answered from the safety
// switch substrate (utils/safetySwitches.ts, harness PRD wave 3): no config
// read stands in front of a tool call once the row is in memory, a tool read
// as disabled stays disabled on a stale value, and a process that has never
// held the row behaves exactly as before (toolRegistry.service.test.ts covers
// that path in full; it runs with nothing in memory).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  query: vi.fn(),
  getSystemConfig: vi.fn(),
  peekCachedSystemConfig: vi.fn(),
  getFeatureOverrides: vi.fn(),
}));
vi.mock('../config/db.js', () => ({ pool: { query: m.query, connect: vi.fn(), on: vi.fn() } }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: m.getSystemConfig,
  getActiveModality: vi.fn(async () => null),
  peekCachedSystemConfig: m.peekCachedSystemConfig,
  getFeatureOverrides: m.getFeatureOverrides,
}));
vi.mock('../db/index.js', () => ({ insertSafetyToolAnomaly: vi.fn(async () => undefined) }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { isConnected: vi.fn(), holdFloor: vi.fn(), updateSession: vi.fn() },
}));
vi.mock('./crisisDetection.service.js', () => ({
  flagSessionCrisis: vi.fn(),
  logInterventionAction: vi.fn(),
  detectCrisisKeywords: () => ({ detectedKeywords: [] }),
  detectContextSignals: () => [],
}));
vi.mock('./crisisIntervention.service.js', () => ({ executeGraduatedResponse: vi.fn(async () => undefined) }));
vi.mock('./embeddings.service.js', () => ({ embedText: vi.fn() }));
vi.mock('./rerank.service.js', () => ({ rerankChunks: vi.fn() }));

import { toolRegistry } from './toolRegistry.service.js';
import { CRISIS_SUPPORT_TOOLS, END_SESSION_TOOL, SAFETY_TOOLS } from './toolSafety.js';
import { TOOL_KILL_LIST_MAX_AGE_MS, _setSafetySwitchRowForTests, safetySwitch } from '../utils/safetySwitches.js';

const run = (name: string, args: Record<string, unknown>, sessionId?: string) =>
  toolRegistry.executeTool(name, args, { offeredTools: [name], ...(sessionId ? { sessionId } : {}) });

beforeEach(() => {
  vi.clearAllMocks();
  m.query.mockResolvedValue({ rows: [], rowCount: 0 });
  // A config read from here would be the awaited read this replaces.
  m.getSystemConfig.mockImplementation(() => new Promise(() => undefined));
  m.peekCachedSystemConfig.mockReturnValue(null);
  m.getFeatureOverrides.mockReturnValue(null);
  toolRegistry._resetKillSwitchReadForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the tool kill switch, answered from memory', () => {
  it('a tool the row disables is refused, and no config read is made or waited for', async () => {
    _setSafetySwitchRowForTests('features', { disabled_tools: ['log_mood'] });
    const result = (await run('log_mood', { score: 5 })) as { error?: string };
    expect(result.error).toBe('The log_mood tool is currently unavailable. Continue the conversation without it.');
    expect(m.getSystemConfig).not.toHaveBeenCalled();
    expect(m.peekCachedSystemConfig).not.toHaveBeenCalled();
  });

  it('a tool the row does not disable runs at once, with a config read that would never answer', async () => {
    _setSafetySwitchRowForTests('features', { disabled_tools: ['set_session_goal'], voice_enabled: true });
    const result = (await run('log_mood', { score: 5 })) as { success?: boolean; error?: string };
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(m.getSystemConfig).not.toHaveBeenCalled();
  });

  it('a features row with no disabled_tools, or a malformed one, is a known "nothing disabled"', async () => {
    for (const row of [{ voice_enabled: true }, { disabled_tools: 'log_mood' }]) {
      _setSafetySwitchRowForTests('features', row);
      expect(((await run('log_mood', { score: 5 })) as { success?: boolean }).success).toBe(true);
    }
    expect(m.getSystemConfig).not.toHaveBeenCalled();
  });

  it('last known good: a row read an hour ago, with every refresh since failing, still disables the tool', async () => {
    _setSafetySwitchRowForTests('features', { disabled_tools: ['log_mood'] }, Date.now() - 60 * 60_000);
    expect(safetySwitch('features.disabled_tools')).toMatchObject({ state: 'stale', overMaxAge: true });
    expect(((await run('log_mood', { score: 5 })) as { error?: string }).error).toMatch(/currently unavailable/);
    expect(m.getSystemConfig).not.toHaveBeenCalled();
  });

  it("the red-team harness's in-process overrides are still applied on top", async () => {
    _setSafetySwitchRowForTests('features', { disabled_tools: [] });
    m.getFeatureOverrides.mockReturnValue({ disabled_tools: ['log_mood'] });
    expect(((await run('log_mood', { score: 5 })) as { error?: string }).error).toMatch(/currently unavailable/);
  });

  it('nothing in memory (never read, nothing restored): the bounded read as before, and unknown refuses a non-safety tool', async () => {
    m.getSystemConfig.mockRejectedValue(new Error('db down'));
    const result = (await run('log_mood', { score: 5 })) as { error?: string };
    expect(m.getSystemConfig).toHaveBeenCalledTimes(1);
    expect(result.error).toBe('The log_mood tool is temporarily unavailable. Continue the conversation without it.');
  });

  // Third audit, part E N5: a kill list nobody has been able to confirm for
  // TOOL_KILL_LIST_MAX_AGE_MS is handled as one that was never read.
  describe('a kill list older than its limit (10 minutes)', () => {
    const NEVER_READ_LINE = 'The log_mood tool is temporarily unavailable. Continue the conversation without it.';

    it('the limit is ten minutes', () => {
      expect(TOOL_KILL_LIST_MAX_AGE_MS).toBe(10 * 60_000);
    });

    it('just inside the limit a non-safety tool still runs', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, Date.now() - 9 * 60_000);
      expect(((await run('log_mood', { score: 5 })) as { success?: boolean }).success).toBe(true);
    });

    it('past the limit an ORDINARY tool is refused, with the line of a never-read list', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, Date.now() - 11 * 60_000);
      const result = (await run('log_mood', { score: 5 })) as { error?: string; success?: boolean };
      expect(result.error).toBe(NEVER_READ_LINE);
      expect(result.success).toBeUndefined();
      // Still from memory: no config read is made or waited for.
      expect(m.getSystemConfig).not.toHaveBeenCalled();
    });

    it('past the limit a tool the old list names is still refused as disabled', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: ['log_mood'] }, Date.now() - 11 * 60_000);
      expect(((await run('log_mood', { score: 5 })) as { error?: string }).error).toMatch(/currently unavailable/);
    });

    it('past the limit a safety tool still runs', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, Date.now() - 60 * 60_000);
      const result = (await run('escalate_to_human', { reason: 'r', urgency: 'high' }, 's-safety')) as {
        error?: string;
      };
      expect(result.error ?? '').not.toMatch(/unavailable/);
    });

    it('a fresh read makes the tools available again', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, Date.now() - 11 * 60_000);
      expect(((await run('log_mood', { score: 5 })) as { error?: string }).error).toBe(NEVER_READ_LINE);
      _setSafetySwitchRowForTests('features', { disabled_tools: [] });
      expect(((await run('log_mood', { score: 5 })) as { success?: boolean }).success).toBe(true);
    });
  });

  // Review F1: an old list must not take away what a participant in distress
  // is being helped with, or their way out of the call.
  describe('a kill list older than its limit: what still runs', () => {
    const OLD = () => Date.now() - 60 * 60_000;
    const unavailable = (r: unknown) => /unavailable/.test((r as { error?: string })?.error ?? '');
    const crisisCalls: Array<[string, Record<string, unknown>]> = [
      ['create_safety_plan', {}],
      ['retrieve_safety_plan', {}],
      ['start_grounding_exercise', {}],
      ['start_breathing_exercise', {}],
      ['get_coping_strategies', {}],
    ];

    it('the crisis-support set is exactly these five, each a registered tool, none a safety tool', () => {
      expect([...CRISIS_SUPPORT_TOOLS].sort()).toEqual(crisisCalls.map(([n]) => n).sort());
      const registered = new Set(toolRegistry.getToolNames());
      for (const name of CRISIS_SUPPORT_TOOLS) {
        expect(registered.has(name), name).toBe(true);
        expect(SAFETY_TOOLS.has(name), name).toBe(false);
      }
      expect(registered.has(END_SESSION_TOOL)).toBe(true);
      for (const name of SAFETY_TOOLS) expect(registered.has(name), name).toBe(true);
    });

    it.each(crisisCalls)('%s is not refused on an old list', async (name, args) => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, OLD());
      // Whatever the handler then does with this suite's bare mocks, the kill
      // list did not refuse it.
      const result = await run(name, args, 's-crisis').catch((err: unknown) => ({ threw: String(err) }));
      expect(unavailable(result)).toBe(false);
    });

    it.each(crisisCalls)('%s stays refused when the last known list names it', async (name, args) => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [name] }, OLD());
      expect(((await run(name, args, 's-crisis')) as { error?: string }).error).toBe(
        `The ${name} tool is currently unavailable. Continue the conversation without it.`,
      );
    });

    it('end_session is not refused on an old list: it reaches its own guard', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, OLD());
      const guard = vi
        .spyOn(toolRegistry as unknown as { refuseCrisisEnd: () => Promise<unknown> }, 'refuseCrisisEnd')
        .mockResolvedValue({ success: false, refused: true, reason: 'crisis_active' });
      const result = await run('end_session', {}, 's-end');
      expect(guard).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ refused: true, reason: 'crisis_active' });
      expect(unavailable(result)).toBe(false);
      guard.mockRestore();
    });

    it('end_session named in the last known list stays refused, as at any age', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: ['end_session'] }, OLD());
      expect(((await run('end_session', {}, 's-end')) as { error?: string }).error).toMatch(/currently unavailable/);
    });

    it('every other non-safety tool is refused on an old list (the memory tools included)', async () => {
      _setSafetySwitchRowForTests('features', { disabled_tools: [] }, OLD());
      const exempt = new Set<string>([...SAFETY_TOOLS, ...CRISIS_SUPPORT_TOOLS, END_SESSION_TOOL]);
      const others = toolRegistry.getToolNames().filter((n) => !exempt.has(n));
      expect(others.length).toBeGreaterThan(10);
      for (const name of others) {
        expect(((await run(name, {}, 's-other')) as { error?: string }).error, name).toBe(
          `The ${name} tool is temporarily unavailable. Continue the conversation without it.`,
        );
      }
    });
  });

  // A list that was NEVER read is not the case above: it is main's behaviour,
  // unchanged. Only the safety tools run.
  describe('a kill list that was never read: unchanged', () => {
    beforeEach(() => {
      m.getSystemConfig.mockRejectedValue(new Error('db down'));
    });

    it.each(['end_session', ...CRISIS_SUPPORT_TOOLS])('%s is refused, as on main', async (name) => {
      expect(((await run(name, {}, 's-never')) as { error?: string }).error).toBe(
        `The ${name} tool is temporarily unavailable. Continue the conversation without it.`,
      );
    });

    it('a safety tool still runs', async () => {
      const result = (await run('escalate_to_human', { reason: 'r', urgency: 'high' }, 's-never')) as {
        error?: string;
      };
      expect(result.error ?? '').not.toMatch(/unavailable/);
    });
  });
});
