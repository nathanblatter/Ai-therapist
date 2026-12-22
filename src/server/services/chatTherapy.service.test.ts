import { describe, it, expect, beforeEach, vi } from 'vitest';

// Capture the input the Responses API is called with, so we can assert that
// injected clinical guidance rides along in the right position.
const {
  createMock,
  getEnabledToolDefinitionsMock,
  executeLoggedToolCallMock,
  recordLlmUsageMock,
  insertTurnLatencyMock,
  getSessionAccessInfoMock,
  getSessionConfigMock,
  getSessionMessagesMock,
} = vi.hoisted(() => ({
  createMock: vi.fn(),
  getEnabledToolDefinitionsMock: vi.fn(),
  executeLoggedToolCallMock: vi.fn(),
  recordLlmUsageMock: vi.fn(),
  insertTurnLatencyMock: vi.fn(),
  getSessionAccessInfoMock: vi.fn(),
  getSessionConfigMock: vi.fn(),
  getSessionMessagesMock: vi.fn(),
}));

vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('openai', () => ({
  default: class {
    responses = { create: createMock };
  },
}));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { getEnabledToolDefinitions: getEnabledToolDefinitionsMock },
}));
vi.mock('./toolExecution.helpers.js', () => ({
  executeLoggedToolCall: executeLoggedToolCallMock,
}));
const { resolveChatModelMock } = vi.hoisted(() => ({ resolveChatModelMock: vi.fn() }));
vi.mock('../utils/chatModel.js', () => ({ resolveChatModel: resolveChatModelMock }));
const getActiveSessionIdsAmongMock = vi.fn();
vi.mock('../db/index.js', () => ({
  recordLlmUsage: recordLlmUsageMock,
  insertTurnLatency: insertTurnLatencyMock,
  getSessionAccessInfo: getSessionAccessInfoMock,
  getSessionConfig: getSessionConfigMock,
  getSessionMessages: getSessionMessagesMock,
  getActiveSessionIdsAmong: (...args: unknown[]) => getActiveSessionIdsAmongMock(...args),
}));

const {
  initializeChatSession,
  sendMessage,
  injectGuidance,
  getConversationHistory,
  endChatSession,
  toResponsesTools,
  isChatSessionUnavailableError,
  evictEndedChatSessions,
  getActiveSessionCount,
} = await import('./chatTherapy.service.js');

const SAMPLE_DEF = {
  type: 'function',
  name: 'show_resource_card',
  description: 'Show a resource card.',
  parameters: { type: 'object', properties: { resource_type: { type: 'string' } }, required: [] },
};

beforeEach(() => {
  vi.clearAllMocks();
  createMock.mockResolvedValue({ output_text: 'assistant reply', output: [] });
  getEnabledToolDefinitionsMock.mockResolvedValue([SAMPLE_DEF]);
  executeLoggedToolCallMock.mockResolvedValue({ result: { success: true }, success: true });
  recordLlmUsageMock.mockResolvedValue(undefined);
  insertTurnLatencyMock.mockResolvedValue(undefined);
  getSessionAccessInfoMock.mockResolvedValue({ status: 'active', user_id: 7, session_type: 'chat' });
  getSessionConfigMock.mockResolvedValue({ instructions: 'STORED PROMPT' });
  getSessionMessagesMock.mockResolvedValue([]);
  resolveChatModelMock.mockResolvedValue('gpt-5.2');
});

describe('chat model selection (system_config.chat_model)', () => {
  it('runs every turn on the model the session started with and meters it under that model', async () => {
    const sid = 'chat_model_pinned';
    initializeChatSession(sid, 'P', 'gpt-6.1-terra');
    // An admin flipping chat_model mid-session must not move this session.
    resolveChatModelMock.mockResolvedValue('gpt-5.2');
    createMock.mockResolvedValue({ output_text: 'ok', output: [], usage: { input_tokens: 10, output_tokens: 4 } });
    await sendMessage(sid, 'hi');
    await sendMessage(sid, 'again');

    for (const call of createMock.mock.calls) expect(call[0].model).toBe('gpt-6.1-terra');
    await vi.waitFor(() => expect(recordLlmUsageMock).toHaveBeenCalledWith(sid, 'chat', 'gpt-6.1-terra', 10, 4));
    endChatSession(sid);
  });

  it('sends no parameter the GPT-6 migration guide says to remove', async () => {
    const sid = 'chat_model_params';
    initializeChatSession(sid, 'P', 'gpt-6.1-terra');
    await sendMessage(sid, 'hi');
    const params = createMock.mock.calls[0][0] as Record<string, unknown>;
    for (const key of ['temperature', 'top_p', 'top_logprobs', 'logprobs', 'reasoning', 'max_tokens']) {
      expect(params, key).not.toHaveProperty(key);
    }
    endChatSession(sid);
  });

  it('after a restart, uses the model stamped on the session record, not the current config', async () => {
    getSessionConfigMock.mockResolvedValue({ instructions: 'STORED PROMPT', ai_model: 'gpt-6.1-terra' });
    resolveChatModelMock.mockResolvedValue('gpt-5.2');
    await sendMessage('chat_model_rehydrated', 'hello');
    expect(createMock.mock.calls[0][0].model).toBe('gpt-6.1-terra');
    endChatSession('chat_model_rehydrated');
  });

  it('falls back to the configured model for a session with no stamp (pre-chat_model sessions)', async () => {
    getSessionConfigMock.mockResolvedValue({ instructions: 'STORED PROMPT', ai_model: null });
    resolveChatModelMock.mockResolvedValue('gpt-5.2');
    await sendMessage('chat_model_unstamped', 'hello');
    expect(createMock.mock.calls[0][0].model).toBe('gpt-5.2');
    endChatSession('chat_model_unstamped');
  });
});

describe('injectGuidance', () => {
  it('is a no-op for an unknown session', () => {
    expect(() => injectGuidance('missing_session', 'guidance')).not.toThrow();
    expect(getConversationHistory('missing_session')).toEqual([]);
  });

  it('places injected system guidance before the latest user turn in the model input', async () => {
    const sid = 'chat_inject';
    initializeChatSession(sid, 'SYSTEM PROMPT');
    injectGuidance(sid, 'CLINICAL GUIDANCE');
    await sendMessage(sid, 'hello there');

    const input = createMock.mock.calls[0][0].input as Array<{ role: string; content: string }>;
    // system prompt first, guidance somewhere before the final user message.
    expect(input[0]).toEqual({ role: 'system', content: 'SYSTEM PROMPT' });
    const guidanceIdx = input.findIndex((m) => m.content === 'CLINICAL GUIDANCE');
    const lastUserIdx = input.map((m) => m.role).lastIndexOf('user');
    expect(guidanceIdx).toBeGreaterThan(0);
    expect(guidanceIdx).toBeLessThan(lastUserIdx);
    expect(input[lastUserIdx].content).toBe('hello there');
    endChatSession(sid);
  });
});

describe('evictEndedChatSessions (ai-therapist-224)', () => {
  it('frees transcripts whose session is no longer active and keeps the live ones', async () => {
    initializeChatSession('chat_live', 'P');
    initializeChatSession('chat_ended', 'P');
    initializeChatSession('chat_gone', 'P');
    const before = getActiveSessionCount();
    getActiveSessionIdsAmongMock.mockResolvedValue(['chat_live']);

    const evicted = await evictEndedChatSessions();

    expect(getActiveSessionIdsAmongMock).toHaveBeenCalledWith(
      expect.arrayContaining(['chat_live', 'chat_ended', 'chat_gone']),
    );
    expect(evicted).toBe(2);
    expect(getActiveSessionCount()).toBe(before - 2);
    expect(getConversationHistory('chat_live')).toHaveLength(1);
    expect(getConversationHistory('chat_ended')).toEqual([]);
    expect(getConversationHistory('chat_gone')).toEqual([]);
    endChatSession('chat_live');
  });

  it('does not touch the DB when nothing is held in memory', async () => {
    getActiveSessionIdsAmongMock.mockClear();
    // Drain anything a prior test left behind.
    getActiveSessionIdsAmongMock.mockResolvedValue([]);
    await evictEndedChatSessions();
    getActiveSessionIdsAmongMock.mockClear();

    expect(await evictEndedChatSessions()).toBe(0);
    expect(getActiveSessionIdsAmongMock).not.toHaveBeenCalled();
  });
});

describe('toResponsesTools', () => {
  it('converts realtime-shaped definitions to Responses function tools with strict off', () => {
    const tools = toResponsesTools([SAMPLE_DEF]);
    expect(tools).toEqual([
      {
        type: 'function',
        name: 'show_resource_card',
        description: 'Show a resource card.',
        parameters: SAMPLE_DEF.parameters,
        strict: false,
      },
    ]);
  });
});

describe('chat tool calling (ai-therapist-118)', () => {
  it('passes the chat-channel tool subset and tool_choice auto to responses.create', async () => {
    const sid = 'chat_tools_1';
    initializeChatSession(sid, 'SYSTEM');
    await sendMessage(sid, 'hi');

    expect(getEnabledToolDefinitionsMock).toHaveBeenCalledWith({ channel: 'chat' });
    const opts = createMock.mock.calls[0][0];
    expect(opts.tool_choice).toBe('auto');
    expect(opts.tools).toEqual(toResponsesTools([SAMPLE_DEF]));
    endChatSession(sid);
  });

  it('replies without tools when the registry lookup fails (fail-open)', async () => {
    getEnabledToolDefinitionsMock.mockRejectedValue(new Error('config down'));
    const sid = 'chat_tools_failopen';
    initializeChatSession(sid, 'SYSTEM');
    const { text } = await sendMessage(sid, 'hi');
    expect(text).toBe('assistant reply');
    const opts = createMock.mock.calls[0][0];
    expect(opts.tools).toBeUndefined();
    expect(opts.tool_choice).toBeUndefined();
    endChatSession(sid);
  });

  it('executes function calls via the registry, feeds outputs back, and surfaces visual toolEvents', async () => {
    const sid = 'chat_tools_2';
    initializeChatSession(sid, 'SYSTEM');

    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'show_resource_card',
            arguments: '{"resource_type":"suicide"}',
          },
          { type: 'function_call', call_id: 'call_2', name: 'remember_this', arguments: '{"fact":"has a dog"}' },
        ],
      })
      .mockResolvedValueOnce({ output_text: 'here are some resources', output: [] });

    const { text, toolEvents } = await sendMessage(sid, 'I feel unsafe');

    expect(text).toBe('here are some resources');
    expect(executeLoggedToolCallMock).toHaveBeenCalledTimes(2);
    expect(executeLoggedToolCallMock).toHaveBeenNthCalledWith(
      1,
      sid,
      'show_resource_card',
      { resource_type: 'suicide' },
      'call_1',
      'chat',
      // The names this turn's request carried (ai-therapist-497).
      { offeredTools: ['show_resource_card'], argumentsParseError: undefined },
    );
    expect(executeLoggedToolCallMock).toHaveBeenNthCalledWith(
      2,
      sid,
      'remember_this',
      { fact: 'has a dog' },
      'call_2',
      'chat',
      // Not offered this turn: the registry refuses it (toolRegistry tests).
      { offeredTools: ['show_resource_card'], argumentsParseError: undefined },
    );

    // Only client-renderable tools ride back to the browser.
    expect(toolEvents).toEqual([
      { name: 'show_resource_card', args: { resource_type: 'suicide' }, result: { success: true } },
    ]);

    // Second model call sees the function_call + function_call_output items.
    const secondInput = createMock.mock.calls[1][0].input as Array<Record<string, unknown>>;
    expect(secondInput).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'function_call', call_id: 'call_1', name: 'show_resource_card' }),
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'call_1',
          output: JSON.stringify({ success: true }),
        }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_2' }),
      ]),
    );

    // The function items persist in history so later turns keep the context.
    const history = getConversationHistory(sid) as Array<Record<string, unknown>>;
    expect(history.some((h) => h['type'] === 'function_call_output' && h['call_id'] === 'call_2')).toBe(true);
    expect(history[history.length - 1]).toEqual({ role: 'assistant', content: 'here are some resources' });
    endChatSession(sid);
  });

  it('caps tool rounds and forces a text reply with tool_choice none on the last round', async () => {
    const sid = 'chat_tools_cap';
    initializeChatSession(sid, 'SYSTEM');

    // Model keeps calling tools forever.
    let n = 0;
    createMock.mockImplementation(async () => ({
      output_text: 'final text',
      output: [{ type: 'function_call', call_id: `call_${n++}`, name: 'show_resource_card', arguments: '{}' }],
    }));

    const { text } = await sendMessage(sid, 'loop');
    expect(text).toBe('final text');
    // 1 initial call + 5 tool rounds = 6 model calls, 5 executions.
    expect(createMock).toHaveBeenCalledTimes(6);
    expect(executeLoggedToolCallMock).toHaveBeenCalledTimes(5);
    expect(createMock.mock.calls[5][0].tool_choice).toBe('none');
    endChatSession(sid);
  });

  it('records chat LLM usage per model call (fire-and-forget)', async () => {
    const sid = 'chat_usage';
    initializeChatSession(sid, 'SYSTEM');
    createMock.mockResolvedValue({ output_text: 'ok', output: [], usage: { input_tokens: 100, output_tokens: 20 } });

    await sendMessage(sid, 'hi');
    await vi.waitFor(() => expect(recordLlmUsageMock).toHaveBeenCalled());
    expect(recordLlmUsageMock).toHaveBeenCalledWith(sid, 'chat', 'gpt-5.2', 100, 20);
    endChatSession(sid);
  });

  it('records one turn_latency row per turn with ttfa == total (telemetry pass 3)', async () => {
    const sid = 'chat_latency';
    initializeChatSession(sid, 'SYSTEM');
    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [{ type: 'function_call', call_id: 'call_1', name: 'show_resource_card', arguments: '{}' }],
      })
      .mockResolvedValueOnce({ output_text: 'done', output: [] });

    await sendMessage(sid, 'first turn');
    await vi.waitFor(() => expect(insertTurnLatencyMock).toHaveBeenCalledTimes(1));

    // One row for the whole turn even though the tool loop made two model calls.
    const row = insertTurnLatencyMock.mock.calls[0][0];
    expect(row.sessionId).toBe(sid);
    expect(row.channel).toBe('chat');
    expect(row.turnIndex).toBe(1);
    // Non-streaming: first output == response done == end of the tool loop.
    expect(row.firstOutputAt).toEqual(row.responseDoneAt);
    expect(row.responseDoneAt.getTime()).toBeGreaterThanOrEqual(row.userDoneAt.getTime());

    await sendMessage(sid, 'second turn');
    await vi.waitFor(() => expect(insertTurnLatencyMock).toHaveBeenCalledTimes(2));
    expect(insertTurnLatencyMock.mock.calls[1][0].turnIndex).toBe(2);
    endChatSession(sid);
  });

  it('passes raw response.output items through verbatim (reasoning items must ride with their function_call)', async () => {
    const sid = 'chat_raw_passthrough';
    initializeChatSession(sid, 'SYSTEM');

    // Reasoning models emit a reasoning item alongside the function_call; a
    // replayed function_call WITHOUT its sibling reasoning item is a 400.
    const reasoningItem = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-blob' };
    const callItem = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'show_resource_card',
      arguments: '{"resource_type":"anxiety"}',
      status: 'completed',
    };
    createMock
      .mockResolvedValueOnce({ output_text: '', output: [reasoningItem, callItem] })
      .mockResolvedValueOnce({ output_text: 'all set', output: [] });

    await sendMessage(sid, 'help');

    // The second model call sees the EXACT items the model produced (extra
    // fields like id/status/encrypted_content intact), then the tool output.
    const secondInput = createMock.mock.calls[1][0].input as Array<Record<string, unknown>>;
    const reasoningIdx = secondInput.findIndex((i) => i === reasoningItem);
    const callIdx = secondInput.findIndex((i) => i === callItem);
    expect(reasoningIdx).toBeGreaterThan(-1);
    expect(callIdx).toBe(reasoningIdx + 1);
    expect(secondInput[callIdx + 1]).toMatchObject({ type: 'function_call_output', call_id: 'call_1' });

    // And they persist verbatim in the stored history for later turns.
    const history = getConversationHistory(sid);
    expect(history).toContain(reasoningItem);
    expect(history).toContain(callItem);
    endChatSession(sid);
  });

  // ai-therapist-497. This used to pin "executes a tool with empty args".
  it('passes unparseable arguments on as a parse error, never as a call with empty args', async () => {
    const sid = 'chat_badargs';
    initializeChatSession(sid, 'SYSTEM');
    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [{ type: 'function_call', call_id: 'call_x', name: 'show_resource_card', arguments: 'not json' }],
      })
      .mockResolvedValueOnce({ output_text: 'done', output: [] });

    const { text } = await sendMessage(sid, 'hi');
    expect(text).toBe('done');
    expect(executeLoggedToolCallMock).toHaveBeenCalledWith(sid, 'show_resource_card', {}, 'call_x', 'chat', {
      offeredTools: ['show_resource_card'],
      argumentsParseError: expect.stringMatching(/JSON/i),
    });
    endChatSession(sid);
  });

  it('treats arguments that parse to something other than an object as no arguments (the registry names what is missing)', async () => {
    const sid = 'chat_badargs_2';
    initializeChatSession(sid, 'SYSTEM');
    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [{ type: 'function_call', call_id: 'call_y', name: 'show_resource_card', arguments: '"all"' }],
      })
      .mockResolvedValueOnce({ output_text: 'done', output: [] });

    await sendMessage(sid, 'hi');
    expect(executeLoggedToolCallMock).toHaveBeenCalledWith(sid, 'show_resource_card', {}, 'call_y', 'chat', {
      offeredTools: ['show_resource_card'],
      argumentsParseError: undefined,
    });
    endChatSession(sid);
  });

  it('offers nothing when the tool list could not be loaded, so nothing can run', async () => {
    const sid = 'chat_notools';
    initializeChatSession(sid, 'SYSTEM');
    getEnabledToolDefinitionsMock.mockRejectedValue(new Error('registry down'));
    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [{ type: 'function_call', call_id: 'call_z', name: 'end_session', arguments: '{}' }],
      })
      .mockResolvedValueOnce({ output_text: 'done', output: [] });

    await sendMessage(sid, 'hi');
    expect(executeLoggedToolCallMock).toHaveBeenCalledWith(sid, 'end_session', {}, 'call_z', 'chat', {
      offeredTools: [],
      argumentsParseError: undefined,
    });
    endChatSession(sid);
  });

  it('returns an overlay only when the call allows it (ai-therapist-367)', async () => {
    const sid = 'chat_overlay_outcomes';
    initializeChatSession(sid, 'SYSTEM');
    const call = (name: string, id: string) => ({ type: 'function_call', call_id: id, name, arguments: '{}' });
    createMock
      .mockResolvedValueOnce({
        output_text: '',
        output: [
          call('show_resource_card', 'c1'),
          call('create_safety_plan', 'c2'),
          call('create_custom_worksheet', 'c3'),
          call('administer_scale', 'c4'),
          call('start_thought_record', 'c5'),
        ],
      })
      .mockResolvedValueOnce({ output_text: 'ok', output: [] });
    executeLoggedToolCallMock
      // The resource card errored: it still shows.
      .mockResolvedValueOnce({ result: { error: 'boom', success: false }, success: false, timedOut: false })
      // The safety plan's write timed out: shown, marked unconfirmed.
      .mockResolvedValueOnce({ result: { error: 'late', success: false }, success: false, timedOut: true })
      // The worksheet's write threw: not shown.
      .mockResolvedValueOnce({ result: { error: 'db', success: false }, success: false, timedOut: false })
      // The scale was refused by its weekly cadence: not shown.
      .mockResolvedValueOnce({ result: { error: 'scale_recently_administered' }, success: true, timedOut: false })
      // A display tool that worked: shown.
      .mockResolvedValueOnce({ result: { success: true }, success: true, timedOut: false });

    const { toolEvents } = await sendMessage(sid, 'hi');
    expect(toolEvents.map((e) => [e.name, e.unconfirmed ?? false])).toEqual([
      ['show_resource_card', false],
      ['create_safety_plan', true],
      ['start_thought_record', false],
    ]);
    endChatSession(sid);
  });
});

// ai-therapist-222: the in-memory history Map is process-local, so a restart
// (every deploy; blue-green cutovers are routine) used to strand every active
// chat session — each turn persisted the participant's words and then threw.
describe('lazy rehydration after a server restart (ai-therapist-222)', () => {
  it('rebuilds history from the DB for an active session this process has never seen', async () => {
    const sid = 'chat_restart';
    // No initializeChatSession: this is a fresh process.
    getSessionConfigMock.mockResolvedValue({ instructions: 'STORED PROMPT' });
    getSessionMessagesMock.mockResolvedValue([
      { role: 'user', content: 'first thing I said' },
      { role: 'assistant', content: 'reply one' },
      // The route persists the current turn BEFORE calling sendMessage.
      { role: 'user', content: 'second thing I said' },
    ]);

    const { text } = await sendMessage(sid, 'second thing I said');
    expect(text).toBe('assistant reply');

    const input = createMock.mock.calls[0][0].input as Array<{ role: string; content: string }>;
    expect(input).toEqual([
      { role: 'system', content: 'STORED PROMPT' },
      { role: 'user', content: 'first thing I said' },
      { role: 'assistant', content: 'reply one' },
      { role: 'user', content: 'second thing I said' },
    ]);
    // The already-persisted turn is sent exactly once, not duplicated.
    expect(input.filter((m) => m.content === 'second thing I said')).toHaveLength(1);

    // And the rebuilt history is cached for the following turns.
    const history = getConversationHistory(sid) as Array<{ role: string; content: string }>;
    expect(history[0]).toEqual({ role: 'system', content: 'STORED PROMPT' });
    expect(history[history.length - 1]).toEqual({ role: 'assistant', content: 'assistant reply' });
    endChatSession(sid);
  });

  it('skips non-conversational and empty rows while preserving order', async () => {
    const sid = 'chat_restart_filter';
    getSessionMessagesMock.mockResolvedValue([
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'internal note' },
      { role: 'assistant', content: '   ' },
      { role: 'assistant', content: 'hi back' },
    ]);

    await sendMessage(sid, 'still here?');
    const input = createMock.mock.calls[0][0].input as Array<{ role: string; content: string }>;
    expect(input).toEqual([
      { role: 'system', content: 'STORED PROMPT' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi back' },
      { role: 'user', content: 'still here?' },
    ]);
    endChatSession(sid);
  });

  it('does not touch the DB when the session is already in memory', async () => {
    const sid = 'chat_warm';
    initializeChatSession(sid, 'LIVE PROMPT');
    await sendMessage(sid, 'hi');
    expect(getSessionAccessInfoMock).not.toHaveBeenCalled();
    expect(getSessionMessagesMock).not.toHaveBeenCalled();
    endChatSession(sid);
  });

  it('fails cleanly (not a 500-shaped error) for an ended session', async () => {
    const sid = 'chat_ended';
    getSessionAccessInfoMock.mockResolvedValue({ status: 'ended', user_id: 7, session_type: 'chat' });

    const err = await sendMessage(sid, 'anyone there?').catch((e: unknown) => e);
    expect(isChatSessionUnavailableError(err)).toBe(true);
    expect((err as { code: string }).code).toBe('session_unavailable');
    expect((err as { participantMessage: string }).participantMessage).toMatch(/start a new session/i);
    // No model call was made and nothing was cached for the dead session.
    expect(createMock).not.toHaveBeenCalled();
    expect(getConversationHistory(sid)).toEqual([]);
  });

  it('fails cleanly for a session that no longer exists', async () => {
    getSessionAccessInfoMock.mockResolvedValue(null);
    const err = await sendMessage('chat_gone', 'hello').catch((e: unknown) => e);
    expect(isChatSessionUnavailableError(err)).toBe(true);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('fails cleanly when no stored instructions exist to rebuild the prompt from', async () => {
    getSessionConfigMock.mockResolvedValue({ instructions: null });
    const err = await sendMessage('chat_noconfig', 'hello').catch((e: unknown) => e);
    expect(isChatSessionUnavailableError(err)).toBe(true);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('refuses to rehydrate a non-chat session', async () => {
    getSessionAccessInfoMock.mockResolvedValue({ status: 'active', user_id: 7, session_type: 'realtime' });
    const err = await sendMessage('chat_voice', 'hello').catch((e: unknown) => e);
    expect(isChatSessionUnavailableError(err)).toBe(true);
    expect(createMock).not.toHaveBeenCalled();
  });
});
