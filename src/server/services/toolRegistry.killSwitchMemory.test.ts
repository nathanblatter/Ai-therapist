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
import { _setSafetySwitchRowForTests, safetySwitch } from '../utils/safetySwitches.js';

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
});
