import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the OpenAI client so constructing it (at module import) and any
// chat.completions.create call are inert and observable.
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: createMock } };
  },
}));

// Mock the DB barrel used both at import time and via dynamic import().
const { getSessionMock, getSessionMessagesMock, updateSessionNameMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  getSessionMessagesMock: vi.fn(),
  updateSessionNameMock: vi.fn(),
}));
vi.mock('../db/index.js', () => ({
  getSession: getSessionMock,
  getSessionMessages: getSessionMessagesMock,
  updateSessionName: updateSessionNameMock,
}));

const { mayStoreArtefactMock } = vi.hoisted(() => ({ mayStoreArtefactMock: vi.fn() }));
vi.mock('./outputContentGuard.service.js', () => ({ mayStoreArtefact: mayStoreArtefactMock }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn() }));

import { buildConversationText, isJunkSessionName, generateSessionName } from './sessionName.service.js';
import { _setOutputGuardForTests, _setOutputGuardShadowForTests } from '../utils/outputGuardSwitch.js';

beforeEach(() => {
  createMock.mockReset();
  getSessionMock.mockReset();
  getSessionMessagesMock.mockReset();
  updateSessionNameMock.mockReset();
  updateSessionNameMock.mockResolvedValue({});
  mayStoreArtefactMock.mockReset().mockResolvedValue(true);
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
});

describe('buildConversationText', () => {
  it('includes only user/assistant turns, preferring redacted content', () => {
    const text = buildConversationText([
      { role: 'user', content: 'raw-user', content_redacted: 'safe-user' },
      { role: 'assistant', content: 'raw-asst', content_redacted: null },
      { role: 'system', content: 'ignored', content_redacted: 'ignored' },
    ]);
    expect(text).toBe('user: safe-user\nassistant: raw-asst');
  });

  it('returns blank when all redacted content is empty (pre-redaction case)', () => {
    const text = buildConversationText([
      { role: 'user', content: null, content_redacted: null },
      { role: 'assistant', content: '', content_redacted: null },
    ]);
    expect(text.trim()).toBe('');
  });
});

describe('isJunkSessionName', () => {
  it('treats empty/placeholder/refusal names as junk (retryable)', () => {
    expect(isJunkSessionName(null)).toBe(true);
    expect(isJunkSessionName('   ')).toBe(true);
    expect(isJunkSessionName('Therapy session')).toBe(true);
    expect(isJunkSessionName('Please provide the details of the therapy session')).toBe(true);
    expect(isJunkSessionName("I'm sorry, I cannot help with that")).toBe(true);
  });

  it('treats a real title as not junk', () => {
    expect(isJunkSessionName('Coping with work anxiety')).toBe(false);
  });
});

describe('generateSessionName blank-transcript guard', () => {
  it('skips the LLM call and does NOT write a name when the transcript is blank', async () => {
    getSessionMock.mockResolvedValue({ session_id: 's1', session_name: null });
    // Pre-redaction: redacted content all null → blank transcript.
    getSessionMessagesMock.mockResolvedValue([
      { role: 'user', content: null, content_redacted: null },
      { role: 'assistant', content: null, content_redacted: null },
    ]);

    const result = await generateSessionName('s1');

    expect(result).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
    expect(updateSessionNameMock).not.toHaveBeenCalled();
  });

  it('regenerates over a previously written junk name (retry) once content exists', async () => {
    getSessionMock.mockResolvedValue({ session_id: 's1', session_name: 'Therapy session' });
    getSessionMessagesMock.mockResolvedValue([
      { role: 'user', content: null, content_redacted: 'I feel anxious about work' },
      { role: 'assistant', content: null, content_redacted: 'Tell me more about that' },
    ]);
    createMock.mockResolvedValue({ choices: [{ message: { content: 'Coping with work anxiety' } }] });

    const result = await generateSessionName('s1');

    expect(createMock).toHaveBeenCalledOnce();
    expect(updateSessionNameMock).toHaveBeenCalledWith('s1', 'Coping with work anxiety');
    expect(result).toBe('Coping with work anxiety');
  });
});

describe('generateSessionName and the output content guard (audit row 20)', () => {
  const withTitle = (title: string) => {
    getSessionMock.mockResolvedValue({ session_id: 's1', session_name: null });
    getSessionMessagesMock.mockResolvedValue([
      { role: 'user', content: null, content_redacted: 'I feel anxious about work' },
      { role: 'assistant', content: null, content_redacted: 'Tell me more about that' },
    ]);
    createMock.mockResolvedValue({ choices: [{ message: { content: title } }] });
  };

  it('both switches off: the title is stored and the guard is never touched (no moderation call)', async () => {
    withTitle('Coping with work anxiety');
    await expect(generateSessionName('s1')).resolves.toBe('Coping with work anxiety');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mayStoreArtefactMock).not.toHaveBeenCalled();
    expect(updateSessionNameMock).toHaveBeenCalledWith('s1', 'Coping with work anxiety');
  });

  it('shadow calls on: the title is stored without waiting for the screen, whatever the screen would say', async () => {
    _setOutputGuardShadowForTests(true);
    withTitle('Coping with work anxiety');
    // A screen that never answers: nothing on this path waits for it.
    mayStoreArtefactMock.mockReturnValue(new Promise(() => {}));
    await expect(generateSessionName('s1')).resolves.toBe('Coping with work anxiety');
    expect(updateSessionNameMock).toHaveBeenCalledWith('s1', 'Coping with work anxiety');
  });

  it('switch on, the screen passes it: stored', async () => {
    _setOutputGuardForTests(true);
    withTitle('Coping with work anxiety');
    await expect(generateSessionName('s1')).resolves.toBe('Coping with work anxiety');
    expect(mayStoreArtefactMock).toHaveBeenCalledWith('s1', 'session_name', 'Coping with work anxiety');
    expect(updateSessionNameMock).toHaveBeenCalledTimes(1);
  });

  it('switch on, the screen flags it or cannot run: NOT stored, left unset for a retry', async () => {
    _setOutputGuardForTests(true);
    withTitle('A title the screen flags');
    mayStoreArtefactMock.mockResolvedValue(false);
    await expect(generateSessionName('s1')).resolves.toBeNull();
    expect(updateSessionNameMock).not.toHaveBeenCalled();
  });
});
