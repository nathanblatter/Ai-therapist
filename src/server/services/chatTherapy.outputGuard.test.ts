import { describe, it, expect, beforeEach, vi } from 'vitest';

// What the output content guard needs from the chat service (audit row 20):
// the reply a turn's text came from, without changing what sendMessage
// returns, and a way to put the fixed text in the model's history in place of
// a withheld reply.
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));

vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('openai', () => ({
  default: class {
    responses = { create: createMock };
  },
}));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { getEnabledToolDefinitions: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../utils/chatModel.js', () => ({ resolveChatModel: vi.fn().mockResolvedValue('gpt-test') }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: async () => 'sid-hash' }));
vi.mock('../db/index.js', () => ({
  recordLlmUsage: vi.fn().mockResolvedValue(undefined),
  insertTurnLatency: vi.fn().mockResolvedValue(undefined),
}));

const { initializeChatSession, sendMessage, getConversationHistory, finalResponseOf, replaceLastAssistantReply } =
  await import('./chatTherapy.service.js');

const MODERATION = {
  output: { flagged: true, category_scores: { 'self-harm/instructions': 0.92 } },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('finalResponseOf', () => {
  it('gives the guard the model reply the text came from, and leaves the result shape alone', async () => {
    initializeChatSession('chat_og_1', 'SYSTEM', 'gpt-test');
    const response = { output_text: 'the reply', output: [], moderation: MODERATION };
    createMock.mockResolvedValueOnce(response);

    const result = await sendMessage('chat_og_1', 'hello');

    expect(result).toEqual({ text: 'the reply', toolEvents: [] });
    expect(Object.keys(result)).toEqual(['text', 'toolEvents']);
    expect(finalResponseOf(result)).toBe(response);
    // The inline moderation request is the one that already ran on every turn.
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0][0]).toMatchObject({ moderation: { model: 'omni-moderation-latest' } });
  });

  it('is undefined for a result this module did not produce', () => {
    expect(finalResponseOf({ text: 'x', toolEvents: [] })).toBeUndefined();
  });
});

describe('replaceLastAssistantReply', () => {
  it("puts the fixed text in the model's history in place of what it wrote", async () => {
    initializeChatSession('chat_og_2', 'SYSTEM', 'gpt-test');
    createMock.mockResolvedValueOnce({ output_text: 'WITHHELD WORDS', output: [] });
    await sendMessage('chat_og_2', 'hello');

    expect(replaceLastAssistantReply('chat_og_2', 'WITHHELD WORDS', 'FIXED TEXT')).toBe(true);
    const history = getConversationHistory('chat_og_2');
    expect(JSON.stringify(history)).not.toContain('WITHHELD WORDS');
    expect(history.at(-1)).toEqual({ role: 'assistant', content: 'FIXED TEXT' });

    // The next turn's request carries the fixed text, not the withheld reply.
    createMock.mockResolvedValueOnce({ output_text: 'next', output: [] });
    await sendMessage('chat_og_2', 'again');
    expect(JSON.stringify(createMock.mock.calls.at(-1)![0].input)).not.toContain('WITHHELD WORDS');
  });

  it('replaces nothing when the last assistant turn is not the reply named, or the session is unknown', async () => {
    initializeChatSession('chat_og_3', 'SYSTEM', 'gpt-test');
    createMock.mockResolvedValueOnce({ output_text: 'a different reply', output: [] });
    await sendMessage('chat_og_3', 'hello');
    expect(replaceLastAssistantReply('chat_og_3', 'WITHHELD WORDS', 'FIXED TEXT')).toBe(false);
    expect(getConversationHistory('chat_og_3').at(-1)).toEqual({ role: 'assistant', content: 'a different reply' });
    expect(replaceLastAssistantReply('no_such_session', 'x', 'y')).toBe(false);
  });
});
