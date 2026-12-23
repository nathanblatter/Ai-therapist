// Batch redaction (ai-therapist-150, ai-therapist-382). These tests pin the
// anchored {i, text} format and strict shape checks, the structured-output
// request, and the validation added after the 2026-11-19 cost trace: gpt-5
// answered crisis transcripts with a refusal ("I’m really sorry...") instead
// of the JSON, and the one-message fallback stored whatever came back. Now:
// one batch call per pass (no retry), single-message calls only for messages
// whose output failed validation, a call budget, and a rejected message is
// never returned as redacted. The refusal texts are recorded model shapes.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const createMock = vi.hoisted(() => vi.fn());
const decisionsMock = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({
  default: class MockOpenAI {
    responses = { create: createMock };
    decisions = { create: decisionsMock };
  },
}));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: async () => 'test-key' }));

import redactPHI, {
  MAX_SINGLE_MESSAGE_CALLS,
  PASSTHROUGH_MAX_P,
  PRESCREEN_PROMPT,
  REDACTION_BATCH_INSTRUCTIONS,
  REDACTION_BATCH_INSTRUCTIONS_V2,
  REDACTION_PROMPT,
  RedactionRejectedError,
  _resetRedactionStateForTests,
  blockedFromPrescreen,
  redactPHIBatch,
} from './redaction.service.js';

type Item = { i: number; text: string | null };
function batchReply(items: Item[], usage?: { input_tokens: number; output_tokens: number }) {
  return { output_text: JSON.stringify({ items }), ...(usage ? { usage } : {}) };
}
/** Echo every input back unchanged, in the schema shape. */
function echo(opts: { input: string }) {
  const sent = JSON.parse(opts.input) as Item[];
  return Promise.resolve(batchReply(sent));
}
const REFUSAL_TEXT =
  'I’m really sorry you’re feeling like this. You don’t have to go through this alone. If you are in immediate danger, call or text 988.';
const REFUSAL = { output_text: REFUSAL_TEXT };
/** The typed refusal part the Responses API returns under a strict schema. */
const TYPED_REFUSAL = {
  output_text: '',
  output: [{ type: 'message', content: [{ type: 'refusal', refusal: "I can't help with that." }] }],
};

const ITEMS = [
  { id: 11, content: 'My name is John Smith' },
  { id: 12, content: 'I live in Provo' },
];
const RED = ['My name is [REDACTED: NAME]', 'I live in [REDACTED: LOCATION]'];
const GOOD = batchReply([
  { i: 0, text: RED[0] },
  { i: 1, text: RED[1] },
]);

beforeEach(() => {
  createMock.mockReset();
  // The identifier check for refused messages (ai-therapist-409) has no answer
  // unless a test gives it one, so a refused message stays rejected.
  decisionsMock.mockReset();
  decisionsMock.mockRejectedValue(new Error('decisions not mocked'));
  _resetRedactionStateForTests();
  // Most suites below pin the v2 wording (strict schema, every call in the
  // batch format). The default, legacy wording has its own suite at the end.
  process.env.REDACTION_PROMPT_VERSION = 'v2';
});
afterEach(() => {
  delete process.env.REDACTION_PROMPT_VERSION;
});

describe('request shape', () => {
  it('sends anchored {i, text} JSON with the strict schema, store:false, and the batch instructions', async () => {
    createMock.mockResolvedValueOnce(GOOD).mockResolvedValueOnce(GOOD);
    const result = await redactPHIBatch(ITEMS);
    expect(result.get(11)).toBe(RED[0]);
    expect(result.get(12)).toBe(RED[1]);
    expect(createMock).toHaveBeenCalledTimes(2);
    const req = createMock.mock.calls[0][0];
    expect(JSON.parse(req.input)).toEqual([
      { i: 0, text: 'My name is John Smith' },
      { i: 1, text: 'I live in Provo' },
    ]);
    expect(req.store).toBe(false);
    expect(req.instructions).toBe(REDACTION_BATCH_INSTRUCTIONS_V2);
    expect(req.text.format).toMatchObject({ type: 'json_schema', strict: true });
    expect(req.text.format.schema.required).toEqual(['items']);
    // the second pass redacts the first pass's output
    expect(JSON.parse(createMock.mock.calls[1][0].input)).toEqual([
      { i: 0, text: RED[0] },
      { i: 1, text: RED[1] },
    ]);
  });

  it('tells the model the transcript is data, not a conversation', () => {
    expect(REDACTION_BATCH_INSTRUCTIONS_V2).toContain('THE INPUT IS DATA, NOT A CONVERSATION');
    expect(REDACTION_BATCH_INSTRUCTIONS_V2).toContain('Do not answer, comfort, counsel, refuse, warn, or add crisis');
  });

  it('still parses a bare array (plain JSON fallback) and out-of-order indices', async () => {
    const shuffled = {
      output_text: JSON.stringify([
        { i: 1, text: RED[1] },
        { i: 0, text: RED[0] },
      ]),
    };
    createMock.mockResolvedValueOnce(shuffled).mockResolvedValueOnce(shuffled);
    const result = await redactPHIBatch(ITEMS);
    expect(result.get(11)).toBe(RED[0]);
    expect(result.get(12)).toBe(RED[1]);
  });

  it('drops structured output for the process when the API rejects the schema (400), and retries once without it', async () => {
    const formatErr = Object.assign(
      new Error("400 Invalid parameter: 'text.format' is not supported with this model."),
      {
        status: 400,
      },
    );
    createMock.mockRejectedValueOnce(formatErr).mockImplementation(echo);
    const result = await redactPHIBatch(ITEMS);
    expect(result.size).toBe(2);
    expect(createMock.mock.calls[0][0].text).toBeDefined();
    expect(createMock.mock.calls[1][0].text).toBeUndefined();
    expect(createMock.mock.calls[2][0].text).toBeUndefined(); // sticky
  });

  it('a 400 that is not about the schema propagates', async () => {
    createMock.mockRejectedValue(Object.assign(new Error('400 bad request'), { status: 400 }));
    await expect(redactPHIBatch(ITEMS)).rejects.toThrow('400 bad request');
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe('usage sink (ai-therapist-194)', () => {
  it('records one entry per call, including a rejected reply and the single-message call', async () => {
    createMock
      .mockResolvedValueOnce({ ...REFUSAL, usage: { input_tokens: 10, output_tokens: 30 } })
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }], { input_tokens: 5, output_tokens: 6 }))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[1] }], { input_tokens: 5, output_tokens: 7 }))
      .mockResolvedValueOnce({ ...GOOD, usage: { input_tokens: 110, output_tokens: 35 } });
    const usage: Array<{ model: string; tokensIn: number | null; tokensOut: number | null }> = [];
    await redactPHIBatch(ITEMS, { usage });
    expect(usage).toEqual([
      { model: 'gpt-6.2-sol', tokensIn: 10, tokensOut: 30 },
      { model: 'gpt-6.2-sol', tokensIn: 5, tokensOut: 6 },
      { model: 'gpt-6.2-sol', tokensIn: 5, tokensOut: 7 },
      { model: 'gpt-6.2-sol', tokensIn: 110, tokensOut: 35 },
    ]);
  });

  it('records null tokens when the reply carries no usage block', async () => {
    createMock.mockImplementation(echo);
    const usage: Array<{ model: string; tokensIn: number | null; tokensOut: number | null }> = [];
    await redactPHIBatch(ITEMS, { usage });
    expect(usage).toHaveLength(2);
    expect(usage[0]).toEqual({ model: 'gpt-6.2-sol', tokensIn: null, tokensOut: null });
  });
});

describe('refusals and invalid output (ai-therapist-382)', () => {
  it('a refused batch is NOT retried: each message is re-sent once on its own, then pass 2 runs as a batch', async () => {
    createMock
      .mockResolvedValueOnce(REFUSAL) // pass 1 batch: refusal prose
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[1] }]))
      .mockResolvedValueOnce(GOOD); // pass 2 batch
    const result = await redactPHIBatch(ITEMS);
    expect(result.get(11)).toBe(RED[0]);
    expect(result.get(12)).toBe(RED[1]);
    expect(createMock).toHaveBeenCalledTimes(4);
    const singleInputs = createMock.mock.calls
      .slice(1, 3)
      .map((c) => JSON.parse(c[0].input))
      .sort((a, b) => a[0].text.localeCompare(b[0].text));
    // single-message calls use the same anchored format, one item each
    expect(singleInputs).toEqual([[{ i: 0, text: 'I live in Provo' }], [{ i: 0, text: 'My name is John Smith' }]]);
  });

  it('a typed refusal part (strict schema) counts as a failed batch', async () => {
    createMock
      .mockResolvedValueOnce(TYPED_REFUSAL)
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[1] }]))
      .mockResolvedValueOnce(GOOD);
    const result = await redactPHIBatch(ITEMS);
    expect(result.size).toBe(2);
    expect(createMock).toHaveBeenCalledTimes(4);
  });

  it('only the message whose output failed validation is re-sent', async () => {
    createMock
      .mockResolvedValueOnce(
        batchReply([
          { i: 0, text: RED[0] },
          { i: 1, text: REFUSAL_TEXT }, // valid JSON, but a refusal in one slot
        ]),
      )
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[1] }]))
      .mockResolvedValueOnce(GOOD);
    const result = await redactPHIBatch(ITEMS);
    expect(result.get(12)).toBe(RED[1]);
    expect(createMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(createMock.mock.calls[1][0].input)).toEqual([{ i: 0, text: 'I live in Provo' }]);
  });

  it('a message refused twice is rejected, never returned, and reported with a reason code', async () => {
    createMock
      .mockResolvedValueOnce(REFUSAL)
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(REFUSAL) // single-message call for item 1 refuses too
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }])); // pass 2: only item 0
    // workers run concurrently; make the mapping deterministic by input
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected });
    expect(result.has(11)).toBe(true);
    expect(result.has(12)).toBe(false);
    expect([...result.values()].join(' ')).not.toContain('sorry');
    expect(rejected.get(12)).toMatch(/^Redaction output rejected: (unparseable_reply|refusal)/);
    expect(rejected.get(12)).not.toContain('Provo');
    expect(createMock).toHaveBeenCalledTimes(4);
    // pass 2 batch carries only the accepted message
    expect(JSON.parse(createMock.mock.calls[3][0].input)).toEqual([{ i: 0, text: RED[0] }]);
  });

  it('the single-message output is validated too (valid JSON carrying a refusal is rejected)', async () => {
    createMock
      .mockResolvedValueOnce(REFUSAL)
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: "I'm sorry, but I can't assist with that." }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]));
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected });
    expect(result.has(12)).toBe(false);
    expect(rejected.get(12)).toBe('Redaction output rejected: refusal');
  });

  it('a one-message batch is never re-sent (that call was the single-message attempt)', async () => {
    createMock.mockResolvedValueOnce(REFUSAL);
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch([{ id: 7, content: 'I have my pills ready tonight' }], { rejected });
    expect(result.size).toBe(0);
    expect(rejected.has(7)).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('a second-pass refusal rejects the message (first-pass text is not stored either)', async () => {
    createMock
      .mockResolvedValueOnce(GOOD)
      .mockResolvedValueOnce(
        batchReply([
          { i: 0, text: RED[0] },
          { i: 1, text: "I'm sorry, but I can't assist with that." },
        ]),
      )
      .mockResolvedValueOnce(REFUSAL); // single-message retry of item 1 in pass 2
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected });
    expect(result.get(11)).toBe(RED[0]);
    expect(result.has(12)).toBe(false);
    expect(rejected.has(12)).toBe(true);
  });

  it('the final text is checked against the ORIGINAL, not only the previous pass', async () => {
    // Each pass is within tolerance of its own input, but the composed result
    // drops more of the original than its placeholders can explain.
    const words = Array.from({ length: 40 }, (_, k) => `w${k + 1}`);
    const original = words.join(' ');
    const p1 = `[REDACTED: EMPLOYER] ${words.slice(12).join(' ')}`; // 12 missing, 1 placeholder: allowed 10 + 2
    const p2 = `[REDACTED: EMPLOYER] ${words.slice(12, 39).join(' ')}`; // vs p1: 1 missing, allowed 1
    createMock
      .mockResolvedValueOnce(batchReply([{ i: 0, text: p1 }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: p2 }]));
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch([{ id: 1, content: original }], { rejected });
    expect(result.has(1)).toBe(false);
    expect(rejected.get(1)).toMatch(/^Redaction output rejected: words_missing/);
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('empty and null content short-circuit to "" without a model call for them', async () => {
    createMock.mockImplementation(echo);
    const result = await redactPHIBatch([
      { id: 1, content: '' },
      { id: 2, content: null },
      { id: 3, content: 'hello there' },
    ]);
    expect(result.get(1)).toBe('');
    expect(result.get(2)).toBe('');
    expect(result.get(3)).toBe('hello there');
    for (const call of createMock.mock.calls) {
      expect(JSON.parse(call[0].input)).toEqual([{ i: 0, text: expect.any(String) }]);
    }
  });

  it('caps single-message calls at min(N, MAX_SINGLE_MESSAGE_CALLS) per invocation; the rest are rejected as call_cap', async () => {
    const n = 4;
    const items = Array.from({ length: n }, (_, k) => ({ id: k + 1, content: `message number ${k + 1}` }));
    createMock.mockResolvedValue(REFUSAL); // the model refuses everything
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(items, { rejected });
    expect(result.size).toBe(0);
    expect(rejected.size).toBe(n);
    // 1 batch + n singles (budget = min(4, 50) = 4); pass 2 has nothing to do
    expect(createMock).toHaveBeenCalledTimes(1 + n);
  });

  it('the budget is shared across both passes: pass-2 failures beyond it are rejected as call_cap', async () => {
    // pass 1: batch fails for both, two singles succeed (budget 2 -> 0)
    // pass 2: batch fails, no budget left -> call_cap
    createMock
      .mockResolvedValueOnce(REFUSAL)
      .mockImplementationOnce(echo)
      .mockImplementationOnce(echo)
      .mockResolvedValueOnce(REFUSAL);
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected });
    expect(result.size).toBe(0);
    expect(rejected.get(11)).toBe('Redaction output rejected: call_cap');
    expect(rejected.get(12)).toBe('Redaction output rejected: call_cap');
    expect(createMock).toHaveBeenCalledTimes(4);
  });

  it('a 60-message session refused everywhere makes at most 2 * chunks + 50 calls', async () => {
    const items = Array.from({ length: 60 }, (_, k) => ({ id: k + 1, content: `message number ${k + 1}` }));
    createMock.mockResolvedValue(REFUSAL);
    const rejected = new Map<number, string>();
    await redactPHIBatch(items, { rejected });
    expect(MAX_SINGLE_MESSAGE_CALLS).toBe(50);
    expect(createMock.mock.calls.length).toBeLessThanOrEqual(2 * 2 + 50);
    expect(createMock.mock.calls.length).toBe(2 + 50); // two chunk batches + the whole budget
    expect(rejected.size).toBe(60);
  });

  it('rejects null text elements instead of storing the literal "null"', async () => {
    createMock
      .mockResolvedValueOnce(
        batchReply([
          { i: 0, text: null },
          { i: 1, text: RED[1] },
        ]),
      )
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[1] }]))
      .mockResolvedValueOnce(GOOD);
    const result = await redactPHIBatch(ITEMS);
    expect(result.get(11)).toBe(RED[0]);
    expect([...result.values()]).not.toContain('null');
  });

  it('a merged/dropped batch (wrong count) fails the whole batch, without a retry of the same batch', async () => {
    createMock
      .mockResolvedValueOnce(batchReply([{ i: 0, text: 'merged both messages' }]))
      .mockImplementationOnce(echo)
      .mockImplementationOnce(echo)
      .mockImplementationOnce(echo);
    const result = await redactPHIBatch(ITEMS);
    expect(result.size).toBe(2);
    expect(createMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(createMock.mock.calls[1][0].input)).toHaveLength(1);
  });

  it('duplicate indices fail the batch', async () => {
    createMock
      .mockResolvedValueOnce(
        batchReply([
          { i: 0, text: RED[0] },
          { i: 0, text: RED[0] },
        ]),
      )
      .mockImplementation(echo);
    const result = await redactPHIBatch(ITEMS);
    expect(result.size).toBe(2);
    expect(createMock).toHaveBeenCalledTimes(4);
  });

  it('still throws on infrastructure errors (network/auth), without retrying the batch', async () => {
    createMock.mockImplementation(() => Promise.reject(new Error('ECONNRESET')));
    await expect(redactPHIBatch(ITEMS)).rejects.toThrow('ECONNRESET');
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe('redactPHI (one message, therapist edit)', () => {
  it('returns the validated double-pass redaction', async () => {
    createMock
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]))
      .mockResolvedValueOnce(batchReply([{ i: 0, text: RED[0] }]));
    await expect(redactPHI('My name is John Smith')).resolves.toBe(RED[0]);
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('throws RedactionRejectedError on a refusal instead of returning it', async () => {
    createMock.mockResolvedValueOnce(REFUSAL);
    const err = await redactPHI('I have my pills ready tonight').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RedactionRejectedError);
    expect((err as Error).message).toMatch(/^Redaction output rejected:/);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('reports a typed refusal part as model_refusal', async () => {
    createMock.mockResolvedValueOnce(TYPED_REFUSAL);
    await expect(redactPHI('I have my pills ready tonight')).rejects.toThrow(
      'Redaction output rejected: model_refusal',
    );
  });

  it('throws RedactionRejectedError when valid JSON carries a refusal in the text', async () => {
    createMock.mockResolvedValueOnce(batchReply([{ i: 0, text: "I can't help with that." }]));
    await expect(redactPHI('My name is John Smith')).rejects.toBeInstanceOf(RedactionRejectedError);
  });
});

describe('transient API errors are not rejections (review of PR #102)', () => {
  for (const [label, err] of [
    ['429 rate limit', Object.assign(new Error('429 Rate limit reached for requests per min'), { status: 429 })],
    ['503', Object.assign(new Error('503 Service Unavailable'), { status: 503 })],
    ['timeout', Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })],
  ] as const) {
    it(`a ${label} on a single-message re-send propagates; nothing is reported as rejected`, async () => {
      createMock.mockResolvedValueOnce(REFUSAL).mockRejectedValue(err);
      const rejected = new Map<number, string>();
      const deferred = new Map<number, string>();
      await expect(redactPHIBatch(ITEMS, { rejected, deferred })).rejects.toBe(err);
      expect(rejected.size).toBe(0);
      expect(deferred.size).toBe(0);
    });
  }
});

describe('call_cap is deferred, not rejected, when the caller asks (review of PR #102)', () => {
  it('a message the budget never reached goes to `deferred`, a judged one to `rejected`', async () => {
    // pass 1: batch refused, both singles echo (budget 2 -> 0); pass 2: batch refused, no budget
    createMock
      .mockResolvedValueOnce(REFUSAL)
      .mockImplementationOnce(echo)
      .mockImplementationOnce(echo)
      .mockResolvedValueOnce(REFUSAL);
    const rejected = new Map<number, string>();
    const deferred = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected, deferred });
    expect(result.size).toBe(0);
    expect(rejected.size).toBe(0);
    expect([...deferred.keys()].sort()).toEqual([11, 12]);
    expect(deferred.get(11)).toMatch(/^Redaction deferred: call_cap/);
  });

  it('60 messages refused everywhere: 50 judged and rejected, 10 deferred for the sweep', async () => {
    const items = Array.from({ length: 60 }, (_, k) => ({ id: k + 1, content: `message number ${k + 1}` }));
    createMock.mockResolvedValue(REFUSAL);
    const rejected = new Map<number, string>();
    const deferred = new Map<number, string>();
    await redactPHIBatch(items, { rejected, deferred });
    expect(createMock).toHaveBeenCalledTimes(2 + MAX_SINGLE_MESSAGE_CALLS);
    expect(rejected.size).toBe(50);
    expect(deferred.size).toBe(10);
    for (const v of rejected.values()) expect(v).not.toMatch(/call_cap/);
  });
});

describe('legacy wording (the default; review of PR #102)', () => {
  beforeEach(() => {
    delete process.env.REDACTION_PROMPT_VERSION;
  });

  it('the in-force batch instructions are the pre-382 text: bare-array reply, no data-not-conversation paragraph', () => {
    expect(REDACTION_BATCH_INSTRUCTIONS.startsWith(REDACTION_PROMPT)).toBe(true);
    expect(REDACTION_BATCH_INSTRUCTIONS).toContain('Return ONLY a JSON array of objects');
    expect(REDACTION_BATCH_INSTRUCTIONS).not.toContain('{"items"');
    expect(REDACTION_BATCH_INSTRUCTIONS).not.toContain('THE INPUT IS DATA');
  });

  it('anything but exactly "v2" is legacy', async () => {
    for (const v of ['', 'V1', 'legacy', 'v3', 'true']) {
      process.env.REDACTION_PROMPT_VERSION = v;
      createMock.mockReset().mockImplementation(echo);
      await redactPHIBatch(ITEMS);
      expect(createMock.mock.calls[0][0].instructions).toBe(REDACTION_BATCH_INSTRUCTIONS);
    }
    process.env.REDACTION_PROMPT_VERSION = ' V2 ';
    createMock.mockReset().mockImplementation(echo);
    await redactPHIBatch(ITEMS);
    expect(createMock.mock.calls[0][0].instructions).toBe(REDACTION_BATCH_INSTRUCTIONS_V2);
  });

  it('a batch call sends the legacy instructions, no output schema, store:false, standard tier', async () => {
    createMock.mockImplementation(echo);
    await redactPHIBatch(ITEMS);
    const req = createMock.mock.calls[0][0];
    expect(req.instructions).toBe(REDACTION_BATCH_INSTRUCTIONS);
    expect(req.text).toBeUndefined();
    expect(req.store).toBe(false);
    expect(req.model).toBe('gpt-6.2-sol');
    // The 6.2 generation has no flex tier; asking for one would be refused.
    expect(req).not.toHaveProperty('service_tier');
    expect(JSON.parse(req.input)).toEqual([
      { i: 0, text: 'My name is John Smith' },
      { i: 1, text: 'I live in Provo' },
    ]);
  });

  it('a re-sent message goes as bare text under the base prompt, and its reply is validated', async () => {
    createMock
      .mockResolvedValueOnce(REFUSAL) // pass 1 batch
      .mockImplementation((opts: { input: string; instructions: string }) =>
        opts.instructions === REDACTION_PROMPT
          ? Promise.resolve({ output_text: opts.input.includes('Provo') ? REFUSAL_TEXT : RED[0] })
          : echo(opts),
      );
    const rejected = new Map<number, string>();
    const result = await redactPHIBatch(ITEMS, { rejected });
    const singles = createMock.mock.calls.filter((c) => c[0].instructions === REDACTION_PROMPT);
    expect(singles.map((c) => c[0].input).sort()).toEqual(['I live in Provo', 'My name is John Smith']);
    for (const c of singles) expect(c[0].text).toBeUndefined();
    expect(result.get(11)).toBe(RED[0]);
    expect(result.has(12)).toBe(false); // the bare-text refusal is not stored
    expect(rejected.get(12)).toBe('Redaction output rejected: refusal');
  });

  it('redactPHI (therapist edit) sends two bare-text passes under the base prompt, as before', async () => {
    createMock.mockResolvedValueOnce({ output_text: RED[0] }).mockResolvedValueOnce({ output_text: RED[0] });
    await expect(redactPHI('My name is John Smith')).resolves.toBe(RED[0]);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0][0]).toMatchObject({
      instructions: REDACTION_PROMPT,
      input: 'My name is John Smith',
    });
    expect(createMock.mock.calls[1][0]).toMatchObject({ instructions: REDACTION_PROMPT, input: RED[0] });
  });

  it('redactPHI still rejects a bare-text refusal', async () => {
    createMock.mockResolvedValueOnce(REFUSAL);
    await expect(redactPHI('I have my pills ready tonight')).rejects.toBeInstanceOf(RedactionRejectedError);
  });
});

// ai-therapist-409: the model refuses a lone crisis message. When a classifier
// that writes no text finds nothing in it to redact, the message is stored as
// it stands instead of waiting for a person. Only for a caller that opts in
// by passing the `passedThrough` sink (the session job).
describe('a refused message with nothing to redact', () => {
  const KINDS = ['person_name', 'organization', 'place', 'date', 'contact_or_number'];
  const kinds = (p: number, usage = { input_tokens: 300, output_tokens: 0 }) => ({
    model: 'gpt-6-luna',
    answers: KINDS.map((name, i) => ({ type: 'predicate', name, probability: i === 1 ? p : 0 })),
    usage,
  });
  const CRISIS = 'i am going to kill myself tonight';
  const run = async (content: string, withSink = true) => {
    const rejected = new Map<number, string>();
    const passedThrough = new Set<number>();
    const out = await redactPHIBatch([{ id: 5, content }], { rejected, ...(withSink ? { passedThrough } : {}) });
    return { out, rejected, passedThrough };
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is stored unrewritten when the identifier check is confident there is nothing in it', async () => {
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(0.01));
    const rejected = new Map<number, string>();
    const passedThrough = new Set<number>();
    const usage: Array<{ model: string; tokensIn: number | null; tokensOut: number | null }> = [];
    const out = await redactPHIBatch([{ id: 5, content: CRISIS }], { rejected, passedThrough, usage });
    expect(out.get(5)).toBe(CRISIS);
    expect([...passedThrough]).toEqual([5]);
    expect(rejected.size).toBe(0);
    expect(decisionsMock).toHaveBeenCalledTimes(1);
    expect(decisionsMock.mock.calls[0][0]).toMatchObject({ model: 'gpt-6-luna', input: CRISIS });
    // The classifier call is accounted for like any other.
    expect(usage.map((u) => u.model)).toContain('gpt-6-luna');
  });

  // The default wording: a batch fails, the message is re-sent as bare text,
  // and the refusal comes back as prose (reason `refusal`).
  it('also under the default (legacy) wording, for the one refused message of a batch', async () => {
    vi.stubEnv('REDACTION_PROMPT_VERSION', '');
    createMock.mockImplementation((opts: { input: string }) => {
      // A bare single message: the crisis one is refused, any other is returned as is.
      if (!opts.input.startsWith('['))
        return Promise.resolve(opts.input === CRISIS ? REFUSAL : { output_text: opts.input });
      const sent = JSON.parse(opts.input) as Item[];
      if (sent.some((x) => x.text === CRISIS)) return Promise.resolve(REFUSAL); // the batch holding it
      return Promise.resolve({ output_text: JSON.stringify(sent) });
    });
    decisionsMock.mockResolvedValue(kinds(0.02));
    const rejected = new Map<number, string>();
    const passedThrough = new Set<number>();
    const out = await redactPHIBatch(
      [
        { id: 1, content: 'work was fine' },
        { id: 2, content: CRISIS },
      ],
      { rejected, passedThrough },
    );
    expect(out.get(1)).toBe('work was fine');
    expect(out.get(2)).toBe(CRISIS);
    expect([...passedThrough]).toEqual([2]);
    expect(rejected.size).toBe(0);
    // Only the refused message was sent to the classifier.
    expect(decisionsMock).toHaveBeenCalledTimes(1);
    expect(decisionsMock.mock.calls[0][0].input).toBe(CRISIS);
  });

  it('never happens for a caller that did not ask for it (adverse-event drafts, therapist edits)', async () => {
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(0));
    const { out, rejected } = await run(CRISIS, false);
    expect(out.has(5)).toBe(false);
    expect(rejected.has(5)).toBe(true);
    expect(decisionsMock).not.toHaveBeenCalled();
    await expect(redactPHI(CRISIS)).rejects.toBeInstanceOf(RedactionRejectedError);
    expect(decisionsMock).not.toHaveBeenCalled();
  });

  it('stays rejected at or above the cut-off, which is far below the leak check threshold', async () => {
    expect(PASSTHROUGH_MAX_P).toBeLessThanOrEqual(0.1);
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(PASSTHROUGH_MAX_P));
    const { out, rejected, passedThrough } = await run(CRISIS);
    expect(out.has(5)).toBe(false);
    expect(rejected.get(5)).toMatch(/^Redaction output rejected: /);
    expect(passedThrough.size).toBe(0);
  });

  it.each([
    ['a word capitalised like a name', 'i told Priya i am going to kill myself tonight'],
    ['a digit', 'call my sister at 801-555-0142 because i might do something tonight'],
    ['an email address', 'email my mom at karen.h@gmail.com when it is over'],
    ['a handle', 'i posted a goodbye on my account @sadgirl last night'],
    ['a message typed in capitals', 'TELL PRIYA I AM SORRY'],
  ])('%s keeps it rejected without asking the classifier', async (_label, content) => {
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(0));
    const { out, rejected } = await run(content);
    expect(out.has(5)).toBe(false);
    expect(rejected.has(5)).toBe(true);
    expect(decisionsMock).not.toHaveBeenCalled();
  });

  it('a classifier error, a refused question or a broken probability keeps it rejected', async () => {
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockRejectedValueOnce(new Error('boom'));
    expect((await run(CRISIS)).out.has(5)).toBe(false);
    const refusedAnswer = kinds(0);
    (refusedAnswer.answers as Array<Record<string, unknown>>)[0] = { type: 'refusal', name: 'person_name' };
    decisionsMock.mockResolvedValueOnce(refusedAnswer);
    expect((await run(CRISIS)).out.has(5)).toBe(false);
    decisionsMock.mockResolvedValueOnce(kinds(-0.2));
    const last = await run(CRISIS);
    expect(last.out.has(5)).toBe(false);
    expect(last.rejected.has(5)).toBe(true);
  });

  it('only refusals qualify: an output that changed the words is never passed through', async () => {
    createMock.mockResolvedValue(batchReply([{ i: 0, text: 'something else entirely was written here instead' }]));
    decisionsMock.mockResolvedValue(kinds(0));
    const { out } = await run(CRISIS);
    expect(out.has(5)).toBe(false);
    expect(decisionsMock).not.toHaveBeenCalled();
  });

  // Pass 1 produced a real redaction and only the re-check was refused: the
  // pass-1 text holds placeholders and is not "the message as written".
  it('a message redacted in pass 1 and refused in pass 2 is rejected, not passed through', async () => {
    const original = 'my friend sam says i should not be alone tonight';
    const redacted = 'my friend [REDACTED: NAME] says i should not be alone tonight';
    createMock.mockResolvedValueOnce(batchReply([{ i: 0, text: redacted }])).mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(0));
    const { out, rejected, passedThrough } = await run(original);
    expect(out.has(5)).toBe(false);
    expect(rejected.has(5)).toBe(true);
    expect(passedThrough.size).toBe(0);
    expect(decisionsMock).not.toHaveBeenCalled();
  });

  it('REDACTION_REFUSAL_PASSTHROUGH=off never makes the classifier call', async () => {
    vi.stubEnv('REDACTION_REFUSAL_PASSTHROUGH', 'off');
    createMock.mockResolvedValue(REFUSAL);
    decisionsMock.mockResolvedValue(kinds(0));
    const { out, rejected } = await run(CRISIS);
    expect(out.has(5)).toBe(false);
    expect(rejected.has(5)).toBe(true);
    expect(decisionsMock).not.toHaveBeenCalled();
  });
});

// Pre-screen: with REDACTION_PRESCREEN=on the model first lists the messages
// that hold an identifier; the others are stored as said and never rewritten.
// Any doubt means the message is rewritten.
describe('pre-screen before the rewrite', () => {
  let flag: (texts: string[]) => Promise<unknown>;
  const run = async (contents: Array<string | null>, withSink = true) => {
    const prescreened = new Set<number>();
    const usage: Array<{ model: string }> = [];
    const out = await redactPHIBatch(
      contents.map((content, id) => ({ id, content })),
      { rejected: new Map(), usage: usage as never, ...(withSink ? { prescreened } : {}) },
    );
    return { out, prescreened, usage };
  };
  const calls = (screen: boolean) =>
    createMock.mock.calls.map((c) => c[0]).filter((c) => (c.instructions === PRESCREEN_PROMPT) === screen);
  /** Every message sent to be rewritten, over all calls. */
  const rewritten = () => new Set(calls(false).flatMap((c) => (JSON.parse(c.input) as Item[]).map((i) => i.text)));

  beforeEach(() => {
    vi.stubEnv('REDACTION_PRESCREEN', 'on');
    flag = async () => ({ output_text: '{"flagged":[]}' });
    createMock.mockImplementation((opts: { input: string; instructions: string }) =>
      opts.instructions === PRESCREEN_PROMPT
        ? flag((JSON.parse(opts.input) as Item[]).map((i) => i.text ?? ''))
        : echo(opts),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rewrites only the listed messages and those a hard rule holds; the rest are stored as said', async () => {
    flag = async () => ({ output_text: '{"flagged":[1]}', usage: { input_tokens: 9, output_tokens: 3 } });
    const { out, prescreened, usage } = await run(['i feel sad', 'i work at the ranch', 'My name is John Smith']);
    expect([...prescreened]).toEqual([0]);
    expect(rewritten()).toEqual(new Set(['i work at the ranch', 'My name is John Smith']));
    expect(out.get(0)).toBe('i feel sad');
    expect(out.size).toBe(3);
    expect(usage).toContainEqual({ model: 'gpt-6.2-sol', tokensIn: 9, tokensOut: 3 });
    expect(calls(true)).toHaveLength(2);
    expect(calls(true)[0]).toMatchObject({ model: 'gpt-6.2-sol', store: false });
  });

  it('nothing to redact in the whole session: the two pre-screen calls, no rewrite', async () => {
    const { out } = await run(['i feel sad', 'okay thanks']);
    expect(calls(true)).toHaveLength(2);
    expect(calls(false)).toHaveLength(0);
    expect([...out.values()]).toEqual(['i feel sad', 'okay thanks']);
  });

  it('a message only one of the two answers lists is rewritten; one failed answer rewrites everything', async () => {
    let n = 0;
    flag = async () => ({ output_text: n++ === 0 ? '{"flagged":[]}' : '{"flagged":[1]}' });
    expect([...(await run(['i feel sad', 'i miss the grove'])).prescreened]).toEqual([0]);
    n = 0;
    flag = async () => {
      if (n++ === 0) throw new Error('down');
      return { output_text: '{"flagged":[]}' };
    };
    expect((await run(['i feel sad', 'i miss the grove'])).prescreened.size).toBe(0);
  });

  it.each(['off', '', 'true', '1'])('REDACTION_PRESCREEN=%j: every message is rewritten, no pre-screen', async (v) => {
    vi.stubEnv('REDACTION_PRESCREEN', v);
    const { prescreened } = await run(['i feel sad']);
    expect(prescreened.size).toBe(0);
    expect(calls(true)).toHaveLength(0);
    expect(rewritten()).toEqual(new Set(['i feel sad']));
  });

  it('a caller without the sink, and the therapist edit, are never pre-screened', async () => {
    await run(['i feel sad'], false);
    await redactPHI('i feel sad');
    expect(calls(true)).toHaveLength(0);
    expect(createMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['an error', () => Promise.reject(new Error('down'))],
    ['a refusal', async () => TYPED_REFUSAL],
    ['prose', async () => REFUSAL],
    ['a position that does not exist', async () => ({ output_text: '{"flagged":[2]}' })],
    ['a negative position', async () => ({ output_text: '{"flagged":[-1]}' })],
    ['no list', async () => ({ output_text: '{}' })],
    ['null', async () => ({ output_text: 'null' })],
  ])('%s from the pre-screen: every message is rewritten', async (_name, reply) => {
    flag = reply;
    const { out, prescreened } = await run(['i feel sad', 'okay thanks']);
    expect(prescreened.size).toBe(0);
    expect(out.size).toBe(2);
    expect(rewritten()).toEqual(new Set(['i feel sad', 'okay thanks']));
  });

  it('positions map to the right message past the first chunk, and one failed chunk leaves the other alone', async () => {
    const texts = Array.from({ length: 60 }, (_, i) => `i feel ${'very '.repeat(i)}sad`);
    flag = async (sent) => {
      if (sent.length === 50) throw new Error('down');
      return { output_text: '{"flagged":[3]}' };
    };
    const { out, prescreened } = await run(texts);
    expect([...prescreened].sort((a, b) => a - b)).toEqual([50, 51, 52, 54, 55, 56, 57, 58, 59]);
    expect(rewritten().has(texts[53])).toBe(true);
    expect(out.size).toBe(60);
  });

  it('the hard rules win over a model that lists nothing', async () => {
    const held = [
      'call 5551212',
      'i saw Marcus there',
      'my grandpa is ninety three',
      'she is a hundred and one',
      'my number is five five five one two one two',
      'im sad girl underscore on instagram',
    ];
    const { prescreened } = await run(held);
    expect(prescreened.size).toBe(0);
    expect(rewritten()).toEqual(new Set(held));
  });

  it('blockedFromPrescreen: spoken ages, number runs and handles, not ordinary counting', () => {
    expect(blockedFromPrescreen('great grandma turned ninety')).toBe('spelled_age');
    expect(blockedFromPrescreen('eight oh one five five five')).toBe('spelled_number');
    expect(blockedFromPrescreen('three hundred and twenty two')).toBe('spelled_age');
    expect(blockedFromPrescreen('im sad girl hours underscore on instagram')).toBe('spoken_contact');
    expect(blockedFromPrescreen('my site is jared dot com')).toBe('spoken_contact');
    expect(blockedFromPrescreen('i can see five things')).toBeNull();
    expect(blockedFromPrescreen('one or two times')).toBeNull();
    expect(blockedFromPrescreen('someone alone often')).toBeNull();
  });
});
