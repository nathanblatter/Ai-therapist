// Changing the delegated backend: the parts the sidebandManager tests do not cover.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BackendSettings } from './backendSettings.js';
import type { LiveSessionState } from './state.js';

let state: { delegationMode: string; toolChoicePin: string | null; toolChoiceReset: NodeJS.Timeout | null };
let backend: BackendSettings;
const sendEvent = vi.fn();

/** Every tool_choice sent to the backend, in order. */
const choices = () => sendEvent.mock.calls.map(([, e]) => e.session.delegation.responses.tool_choice);

beforeEach(() => {
  vi.useFakeTimers();
  sendEvent.mockClear();
  state = { delegationMode: 'responses', toolChoicePin: null, toolChoiceReset: null };
  backend = new BackendSettings({
    session: () => state as unknown as LiveSessionState,
    sendEvent,
    appendInstructions: async () => undefined,
  });
});

afterEach(() => vi.useRealTimers());

it('a forced tool is released once: a second release sends nothing', async () => {
  await backend.triggerTool('s', 'find_worksheet');
  backend.releaseToolChoicePin('s');
  backend.releaseToolChoicePin('s');
  expect(choices()).toEqual([{ type: 'function', name: 'find_worksheet' }, 'auto']);
});

it('forcing a second tool restarts the time limit, so the first one does not release it early', async () => {
  await backend.triggerTool('s', 'first');
  await vi.advanceTimersByTimeAsync(30_000);
  await backend.triggerTool('s', 'second');
  await vi.advanceTimersByTimeAsync(44_999);
  expect(state.toolChoicePin).toBe('second');
  await vi.advanceTimersByTimeAsync(1);
  expect(state.toolChoicePin).toBeNull();
  expect(choices().filter((c) => c === 'auto')).toHaveLength(1);
});
