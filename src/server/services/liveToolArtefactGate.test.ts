// The output content guard's gate for GPT-Live tool calls (harness wave 4).
// The manager's side of it is in sidebandManager.service.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const guard = vi.hoisted(() => ({ enforceToolArtefact: vi.fn(), shadowToolArtefact: vi.fn() }));
vi.mock('./outputContentGuard.service.js', () => guard);

import {
  gateLiveToolCall,
  LIVE_DISPLAY_SCREEN_TIMEOUT_MS,
  LIVE_HELD_RESULT,
  liveScreenTimeoutMs,
} from './liveToolArtefactGate.js';
import {
  ARTEFACT_TOOL_NAMES,
  _setOutputGuardForTests,
  _setOutputGuardShadowForTests,
} from '../utils/outputGuardSwitch.js';
import { OVERLAY_NOT_SHOWN_NOTE, TOOL_OVERLAYS, VOICE_OVERLAY_FALLBACK_MS } from '../../shared/toolOverlayPolicy.js';
import { clearVoiceToolOutcomes, getVoiceToolOutcome } from './toolOverlays.js';

const S = 'sess_live_gate';
const flushImports = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  guard.enforceToolArtefact.mockReset().mockResolvedValue({ held: false });
  guard.shadowToolArtefact.mockReset();
  _setOutputGuardForTests(false);
  _setOutputGuardShadowForTests(false);
  clearVoiceToolOutcomes();
});
afterEach(() => {
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
  vi.restoreAllMocks();
});

describe('gateLiveToolCall', () => {
  it('both switches off: never held, and the guard is not even loaded', async () => {
    for (const name of ARTEFACT_TOOL_NAMES) {
      expect(await gateLiveToolCall(S, 'c1', name, { goal: 'x', prompt: 'y' }, false)).toEqual({ held: false });
    }
    await flushImports();
    expect(guard.enforceToolArtefact).not.toHaveBeenCalled();
    expect(guard.shadowToolArtefact).not.toHaveBeenCalled();
  });

  it('guard off, shadow on: never held; the shadow screen is started for an artefact tool only', async () => {
    _setOutputGuardShadowForTests(true);
    expect(await gateLiveToolCall(S, 'c1', 'set_session_goal', { goal: 'sleep better' }, false)).toEqual({
      held: false,
    });
    expect(await gateLiveToolCall(S, 'c2', 'find_worksheet', { topic: 'sleep' }, false)).toEqual({ held: false });
    await flushImports();
    expect(guard.shadowToolArtefact.mock.calls).toEqual([[S, 'set_session_goal', { goal: 'sleep better' }]]);
    expect(guard.enforceToolArtefact).not.toHaveBeenCalled();
  });

  it('guard on: an artefact tool is screened on the voice channel and the verdict decides', async () => {
    _setOutputGuardForTests(true);
    expect(await gateLiveToolCall(S, 'c1', 'set_session_goal', { goal: 'sleep better' }, false)).toEqual({
      held: false,
    });
    expect(guard.enforceToolArtefact).toHaveBeenCalledWith(
      S,
      'set_session_goal',
      { goal: 'sleep better' },
      'voice',
      {},
    );
    guard.enforceToolArtefact.mockResolvedValue({ held: true });
    expect(await gateLiveToolCall(S, 'c2', 'set_session_goal', { goal: 'x' }, false)).toEqual({ held: true });
  });

  it('guard on: other tools and unparseable arguments are not screened', async () => {
    _setOutputGuardForTests(true);
    expect(await gateLiveToolCall(S, 'c1', 'find_worksheet', { topic: 'sleep' }, false)).toEqual({ held: false });
    expect(await gateLiveToolCall(S, 'c2', 'set_session_goal', {}, true)).toEqual({ held: false });
    expect(guard.enforceToolArtefact).not.toHaveBeenCalled();
  });

  it('guard on, the gate throws: a blocking tool is held, the never-blocked safety plan is not', async () => {
    _setOutputGuardForTests(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    guard.enforceToolArtefact.mockRejectedValue(new Error('broke'));
    expect(await gateLiveToolCall(S, 'c1', 'remember_this', { fact: 'x' }, false)).toEqual({ held: true });
    expect(await gateLiveToolCall(S, 'c2', 'create_safety_plan', { warning_signs: ['x'] }, false)).toEqual({
      held: false,
    });
  });

  it('a held call with an overlay: the browser is answered "hidden" at once, without the held text', async () => {
    _setOutputGuardForTests(true);
    guard.enforceToolArtefact.mockResolvedValue({ held: true });
    const seen: Array<{ event: string; data: Record<string, unknown> }> = [];
    (global as unknown as { io?: unknown }).io = {
      to: () => ({ emit: (event: string, data: Record<string, unknown>) => seen.push({ event, data }) }),
    };
    try {
      await gateLiveToolCall(S, 'jp_1', 'show_journaling_prompt', { prompt: 'the held words' }, false);
    } finally {
      delete (global as unknown as { io?: unknown }).io;
    }
    expect(seen).toEqual([
      {
        event: 'session:tool-outcome',
        data: { sessionId: S, callId: 'jp_1', name: 'show_journaling_prompt', args: {}, overlay: 'hidden' },
      },
    ]);
    // And it is what the browser's HTTP poll is answered with.
    expect(getVoiceToolOutcome(S, 'jp_1')).toEqual({
      callId: 'jp_1',
      name: 'show_journaling_prompt',
      args: {},
      overlay: 'hidden',
    });
    // A held call with no overlay has nothing to tell the browser.
    await gateLiveToolCall(S, 'g_1', 'set_session_goal', { goal: 'x' }, false);
    expect(getVoiceToolOutcome(S, 'g_1')).toBeNull();
  });

  it('the held result is the existing "nothing is on the screen" envelope', () => {
    expect(LIVE_HELD_RESULT).toEqual({ success: false, error: OVERLAY_NOT_SHOWN_NOTE });
  });
});

describe('the screen\u2019s time allowance on GPT-Live', () => {
  it('every overlay the browser shows by itself after its bound is screened inside that bound', () => {
    const selfShowing = [...ARTEFACT_TOOL_NAMES].filter(
      (name) => TOOL_OVERLAYS[name]?.withoutOutcome === 'show_after_bound',
    );
    expect(selfShowing.sort()).toEqual(['display_session_recap', 'show_journaling_prompt']);
    for (const name of selfShowing) {
      expect(liveScreenTimeoutMs(name)).toBe(LIVE_DISPLAY_SCREEN_TIMEOUT_MS);
      expect(liveScreenTimeoutMs(name) as number).toBeLessThan(VOICE_OVERLAY_FALLBACK_MS);
    }
  });

  it('a tool the browser never shows without the server\u2019s word keeps the guard\u2019s own allowance', () => {
    for (const name of ['create_custom_worksheet', 'create_safety_plan', 'set_session_goal', 'remember_this']) {
      expect(liveScreenTimeoutMs(name)).toBeUndefined();
    }
  });
});
