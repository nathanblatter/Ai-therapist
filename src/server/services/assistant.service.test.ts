// Assistant service: role matrix enforcement, caller-identity injection into
// tool scoping, output projection (no free-text columns), audit rows, and the
// tool loop against a mocked Responses client.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const dbMocks = vi.hoisted(() => ({
  listSessions: vi.fn(),
  getAllCrisisData: vi.fn(),
  listCaseworkerRoster: vi.fn(),
  getAllUsers: vi.fn(),
  listEscalations: vi.fn(),
  listWorkItemsForMember: vi.fn(),
  listWorkItemsForOrg: vi.fn(),
  isAssigned: vi.fn(),
}));
vi.mock('../db/index.js', () => dbMocks);

const poolMocks = vi.hoisted(() => ({ pool: { query: vi.fn() } }));
vi.mock('../config/db.js', () => poolMocks);

const surveyMocks = vi.hoisted(() => ({ getSurveyDataOverview: vi.fn() }));
vi.mock('./surveyData.service.js', () => surveyMocks);

vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('sk-test') }));

const configMocks = vi.hoisted(() => ({ getSystemConfig: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => configMocks);

const agentsMocks = vi.hoisted(() => ({ runTurn: vi.fn(), sweep: vi.fn() }));
vi.mock('./assistantAgentsApi.service.js', () => ({
  agentsApiBackend: { id: 'agents_api', runTurn: agentsMocks.runTurn },
  sweepOrphanedAgentSessions: agentsMocks.sweep,
}));

import { createHash } from 'node:crypto';
import {
  agentsApiSweepTick,
  assistantSystemPrompt,
  CLINICAL_CALL_RULE,
  runAssistantTurn,
  setAssistantClientForTest,
  startAgentsApiSweeper,
  stopAgentsApiSweeper,
  type AssistantContext,
} from './assistant.service.js';

const CTX_RESEARCHER: AssistantContext = { userId: 1, role: 'researcher', username: 'nathan', orgId: 5 };
const CTX_CASEWORKER: AssistantContext = { userId: 9, role: 'caseworker', username: 'cw', orgId: 5 };

function fakeClient(script: Array<{ output_text?: string; output?: unknown[] }>) {
  let i = 0;
  const create = vi.fn().mockImplementation(() => {
    const step = script[Math.min(i, script.length - 1)];
    i++;
    return Promise.resolve({
      output_text: step.output_text ?? '',
      output: step.output ?? [],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });
  return { client: { responses: { create } }, create };
}

beforeEach(() => {
  vi.clearAllMocks();
  poolMocks.pool.query.mockResolvedValue({ rows: [] });
  configMocks.getSystemConfig.mockResolvedValue({ features: {} });
});

describe('backend selection (features.assistant_agents_api_enabled)', () => {
  // The exact request the stateless backend has always sent. Pinned so the
  // flag-off path stays byte-for-byte what it was before the seam existed.
  const EXPECTED_STATELESS_REQUEST = {
    model: 'gpt-5.2',
    input: [
      {
        role: 'system',
        content: [
          'You are the admin data assistant for a mental-health research platform. You answer staff questions strictly from the results of your tools, which run under the asker’s own access scope.',
          'The asker is cw with role "caseworker". Available tools: session_stats, crisis_events, escalations, work_queue, caseload_roster, user_lookup.',
          'Rules:',
          '- Only state facts that appear in tool results. If the tools cannot answer, say so and name the panel that can.',
          '- You have no access to session transcripts, message bodies, or any verbatim participant text, for any role. If asked, explain that the assistant only works with aggregates, scores, and statuses.',
          '- Never speculate about clinical state or give clinical advice; point to the relevant clinician workflow instead.',
          CLINICAL_CALL_RULE,
          '- Be concise. Use plain sentences or small markdown tables. No emojis.',
          '- End answers derived from data with a one-line note of which tools you used.',
        ].join('\n'),
      },
      { role: 'user', content: 'hi' },
    ],
    store: false,
    tool_choice: 'auto',
  };

  // SHA-256 of JSON.stringify(request) for the turn below, taken from main at
  // 4440562 (before the backend seam existed) with this same test. It covers
  // every byte sent to OpenAI: the prompt, the tool definitions and their
  // order, store:false and tool_choice. A deliberate change to the stateless
  // request has to update this value in the same commit.
  const STATELESS_REQUEST_SHA256 = '3805f2e5544fccc0917f9e04d07f3774e39720224fc82bd9f717b42638fd2e1d';

  for (const features of [
    undefined,
    {},
    { assistant_agents_api_enabled: false },
    { assistant_agents_api_enabled: 'true' },
    { assistant_agents_api_enabled: 1 },
  ]) {
    it(`uses the stateless backend, unchanged, when features = ${JSON.stringify(features)}`, async () => {
      configMocks.getSystemConfig.mockResolvedValue(features === undefined ? {} : { features });
      const { client, create } = fakeClient([{ output_text: 'Hello.' }]);
      setAssistantClientForTest(client as never);
      const result = await runAssistantTurn(CTX_CASEWORKER, [{ role: 'user', content: 'hi' }]);
      expect(result).toEqual({ answer: 'Hello.', toolCalls: [] });
      expect(agentsMocks.runTurn).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
      const req = create.mock.calls[0][0] as Record<string, unknown>;
      expect(req).toMatchObject(EXPECTED_STATELESS_REQUEST);
      expect(createHash('sha256').update(JSON.stringify(req)).digest('hex')).toBe(STATELESS_REQUEST_SHA256);
      expect(Object.keys(req).sort()).toEqual(['input', 'model', 'store', 'tool_choice', 'tools']);
      expect((req.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
        'session_stats',
        'crisis_events',
        'escalations',
        'work_queue',
        'caseload_roster',
        'user_lookup',
      ]);
      // Audit row keeps the bare model name it always recorded.
      const auditArgs = poolMocks.pool.query.mock.calls.at(-1)![1] as unknown[];
      expect(auditArgs[4]).toBe('gpt-5.2');
    });
  }

  describe('orphaned-session sweeper', () => {
    const flag = (on: boolean) =>
      configMocks.getSystemConfig.mockResolvedValue({ features: { assistant_agents_api_enabled: on } });

    beforeEach(() => {
      stopAgentsApiSweeper();
      agentsMocks.sweep.mockResolvedValue(0);
    });
    afterEach(() => {
      stopAgentsApiSweeper();
      vi.useRealTimers();
    });

    it('does nothing while the flag is off', async () => {
      flag(false);
      expect(await agentsApiSweepTick()).toBe(0);
      expect(agentsMocks.sweep).not.toHaveBeenCalled();
    });

    it('sweeps on every tick while the flag is on, and for three more after it goes off', async () => {
      flag(true);
      agentsMocks.sweep.mockResolvedValue(2);
      expect(await agentsApiSweepTick()).toBe(2);
      await agentsApiSweepTick();
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(2);
      flag(false);
      for (let i = 0; i < 6; i++) await agentsApiSweepTick();
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(5);
    });

    it('never throws: a failed sweep is logged and the next tick tries again', async () => {
      flag(true);
      agentsMocks.sweep.mockRejectedValueOnce(new Error('openai down'));
      await expect(agentsApiSweepTick()).resolves.toBe(0);
      configMocks.getSystemConfig.mockRejectedValueOnce(new Error('db down'));
      await expect(agentsApiSweepTick()).resolves.toBe(0);
      flag(true);
      await agentsApiSweepTick();
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(2);
    });

    it('runs once at startup and then on a timer that does not keep the process alive', async () => {
      vi.useFakeTimers();
      flag(true);
      const unref = vi.fn();
      const realSetInterval = globalThis.setInterval;
      const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
        const handle = realSetInterval(fn, ms);
        handle.unref = unref as never;
        return handle;
      }) as never);
      startAgentsApiSweeper();
      startAgentsApiSweeper(); // idempotent
      expect(spy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(1); // at startup
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(2); // a quiet assistant still sweeps
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(agentsMocks.sweep).toHaveBeenCalledTimes(3);
      spy.mockRestore();
    });
  });

  it('routes to the Agents API backend only when the flag is exactly true', async () => {
    configMocks.getSystemConfig.mockResolvedValue({ features: { assistant_agents_api_enabled: true } });
    agentsMocks.runTurn.mockResolvedValue({ answer: 'From agents.', toolCalls: [] });
    const { client, create } = fakeClient([{ output_text: 'unused' }]);
    setAssistantClientForTest(client as never);
    const result = await runAssistantTurn(CTX_RESEARCHER, [{ role: 'user', content: 'hi' }]);
    expect(result.answer).toBe('From agents.');
    expect(agentsMocks.runTurn).toHaveBeenCalledWith(CTX_RESEARCHER, [{ role: 'user', content: 'hi' }]);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('runAssistantTurn', () => {
  it('returns plain text when the model calls no tools', async () => {
    const { client } = fakeClient([{ output_text: 'Hello.' }]);
    setAssistantClientForTest(client as never);
    const result = await runAssistantTurn(CTX_RESEARCHER, [{ role: 'user', content: 'hi' }]);
    expect(result.answer).toBe('Hello.');
    expect(result.toolCalls).toEqual([]);
    // audit row still written
    expect(poolMocks.pool.query).toHaveBeenCalledWith(expect.stringContaining('assistant_audit'), expect.any(Array));
  });

  it('executes a tool with the caller identity injected and returns projected rows to the model', async () => {
    dbMocks.listSessions.mockResolvedValue([
      { session_id: 's1', username: 'p42', status: 'ended', secret_notes: 'MUST NOT LEAK', start_time: 't' },
    ]);
    const { client, create } = fakeClient([
      { output: [{ type: 'function_call', name: 'session_stats', call_id: 'c1', arguments: '{}' }] },
      { output_text: 'One session.' },
    ]);
    setAssistantClientForTest(client as never);

    const result = await runAssistantTurn(CTX_CASEWORKER, [{ role: 'user', content: 'sessions?' }]);
    expect(result.answer).toBe('One session.');
    expect(result.toolCalls).toEqual([{ name: 'session_stats', rowCount: 1 }]);
    // caseworker => caseload scope (their own userId) + org
    expect(dbMocks.listSessions).toHaveBeenCalledWith(expect.any(Object), 9, 5);
    // the tool output fed back to the model is whitelist-projected
    const secondCall = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
    const toolOutput = secondCall.input.find((i) => i.type === 'function_call_output') as { output: string };
    expect(toolOutput.output).toContain('s1');
    expect(toolOutput.output).not.toContain('MUST NOT LEAK');
  });

  it('refuses tools outside the role matrix without executing anything', async () => {
    const { client } = fakeClient([
      { output: [{ type: 'function_call', name: 'study_overview', call_id: 'c1', arguments: '{}' }] },
      { output_text: 'Not available.' },
    ]);
    setAssistantClientForTest(client as never);
    const result = await runAssistantTurn(CTX_CASEWORKER, [{ role: 'user', content: 'study stats?' }]);
    expect(surveyMocks.getSurveyDataOverview).not.toHaveBeenCalled();
    expect(result.toolCalls).toEqual([{ name: 'study_overview', rowCount: 0 }]);
  });

  describe('survey tools are scoped to the caller organization (ai-therapist-498)', () => {
    const overview = {
      funnel: { baselineFinished: 3, accountsCreated: 2, unlinkedFinished: 0 },
      participants: [
        { userId: 42, username: 'p42', studyWeek: 2, weekly: { 1: {} }, baseline: {}, exit: null, week12: null },
        { userId: 43, username: 'p43', studyWeek: 1, weekly: {}, baseline: null, exit: null, week12: null },
      ],
      weeklyAggregates: [],
      instrumentAggregates: [],
    };
    const call = (name: string) =>
      fakeClient([
        { output: [{ type: 'function_call', name, call_id: 'c1', arguments: '{}' }] },
        { output_text: 'Done.' },
      ]);

    it.each([
      ['study_overview', 5],
      ['study_overview', 9],
      ['survey_completion', 5],
      ['survey_completion', 9],
    ])("%s reads the overview of organization %i, the caller's own", async (tool, orgId) => {
      surveyMocks.getSurveyDataOverview.mockResolvedValue(overview);
      const { client } = call(tool);
      setAssistantClientForTest(client as never);
      await runAssistantTurn({ ...CTX_RESEARCHER, orgId }, [{ role: 'user', content: 'surveys?' }]);
      expect(surveyMocks.getSurveyDataOverview.mock.calls).toEqual([[orgId]]);
    });

    it.each(['study_overview', 'survey_completion'])(
      '%s fails closed for a caller with no organization: nothing is read, zero rows',
      async (tool) => {
        const { client, create } = call(tool);
        setAssistantClientForTest(client as never);
        const result = await runAssistantTurn({ ...CTX_RESEARCHER, orgId: null }, [{ role: 'user', content: 'x' }]);
        expect(surveyMocks.getSurveyDataOverview).not.toHaveBeenCalled();
        expect(result.toolCalls).toEqual([{ name: tool, rowCount: 0 }]);
        const second = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
        const output = second.input.find((i) => i.type === 'function_call_output') as { output: string };
        expect(output.output).toContain('This lookup failed');
      },
    );

    it('a therapist gets their organization first, then only their caseload', async () => {
      surveyMocks.getSurveyDataOverview.mockResolvedValue(overview);
      dbMocks.listCaseworkerRoster.mockResolvedValue([{ client_id: 42 }]);
      const { client, create } = call('survey_completion');
      setAssistantClientForTest(client as never);
      await runAssistantTurn({ userId: 7, role: 'therapist', username: 't', orgId: 5 }, [
        { role: 'user', content: 'surveys?' },
      ]);
      expect(surveyMocks.getSurveyDataOverview.mock.calls).toEqual([[5]]);
      const second = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
      const output = second.input.find((i) => i.type === 'function_call_output') as { output: string };
      expect(output.output).toContain('p42');
      expect(output.output).not.toContain('p43');
    });
  });

  it('scopes user_lookup to the caseload for care-team callers', async () => {
    dbMocks.getAllUsers.mockResolvedValue([
      { userid: 42, username: 'p42', role: 'participant', study_status: 'active', created_at: 't' },
      { userid: 43, username: 'p43', role: 'participant', study_status: 'active', created_at: 't' },
    ]);
    dbMocks.isAssigned.mockImplementation((_m: number, c: number) => Promise.resolve(c === 42));
    const { client, create } = fakeClient([
      { output: [{ type: 'function_call', name: 'user_lookup', call_id: 'c1', arguments: '{"username":"p4"}' }] },
      { output_text: 'Found p42.' },
    ]);
    setAssistantClientForTest(client as never);
    await runAssistantTurn(CTX_CASEWORKER, [{ role: 'user', content: 'who is p4?' }]);
    // Org-scoped read (ai-therapist-277) and then the caseload filter.
    expect(dbMocks.getAllUsers).toHaveBeenCalledWith(null, 5);
    const secondCall = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
    const toolOutput = secondCall.input.find((i) => i.type === 'function_call_output') as { output: string };
    expect(toolOutput.output).toContain('p42');
    expect(toolOutput.output).not.toContain('p43');
  });

  it('scopes user_lookup to the researcher organization (ai-therapist-277)', async () => {
    // getAllUsers is the org-scoped read: a cross-org participant never comes
    // back from it, so the only rows the model can see are the caller org's.
    dbMocks.getAllUsers.mockImplementation((_scope: number | null, orgId: number | null) =>
      Promise.resolve(
        orgId === 5
          ? [{ userid: 42, username: 'p42', role: 'participant', study_status: 'active', created_at: 't' }]
          : [
              { userid: 42, username: 'p42', role: 'participant', study_status: 'active', created_at: 't' },
              { userid: 77, username: 'p42_other_org', role: 'participant', study_status: 'active', created_at: 't' },
            ],
      ),
    );
    const { client, create } = fakeClient([
      { output: [{ type: 'function_call', name: 'user_lookup', call_id: 'c1', arguments: '{"username":"p42"}' }] },
      { output_text: 'Found p42.' },
    ]);
    setAssistantClientForTest(client as never);
    await runAssistantTurn(CTX_RESEARCHER, [{ role: 'user', content: 'who is p42?' }]);
    expect(dbMocks.getAllUsers).toHaveBeenCalledTimes(1);
    expect(dbMocks.getAllUsers).toHaveBeenCalledWith(null, 5);
    expect(dbMocks.isAssigned).not.toHaveBeenCalled();
    const secondCall = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
    const toolOutput = secondCall.input.find((i) => i.type === 'function_call_output') as { output: string };
    expect(toolOutput.output).toContain('p42');
    expect(toolOutput.output).not.toContain('p42_other_org');
  });

  it('fails closed on user_lookup when the caller has no resolvable organization', async () => {
    const { client, create } = fakeClient([
      { output: [{ type: 'function_call', name: 'user_lookup', call_id: 'c1', arguments: '{"username":"p4"}' }] },
      { output_text: 'Nothing.' },
    ]);
    setAssistantClientForTest(client as never);
    const result = await runAssistantTurn({ ...CTX_RESEARCHER, orgId: null }, [
      { role: 'user', content: 'who is p4?' },
    ]);
    expect(dbMocks.getAllUsers).not.toHaveBeenCalled();
    expect(result.toolCalls).toEqual([{ name: 'user_lookup', rowCount: 0 }]);
    const secondCall = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
    const toolOutput = secondCall.input.find((i) => i.type === 'function_call_output') as { output: string };
    expect(JSON.parse(toolOutput.output)).toEqual([]);
  });

  // Harness audit row 12 (b): the three bulk reads that took the caller's
  // organization as given, and would have read every organization on null.
  it.each(['session_stats', 'crisis_events', 'escalations'])(
    '%s fails closed for a researcher with no organization: nothing is read, zero rows',
    async (tool) => {
      const { client, create } = fakeClient([
        { output: [{ type: 'function_call', name: tool, call_id: 'c1', arguments: '{}' }] },
        { output_text: 'Nothing.' },
      ]);
      setAssistantClientForTest(client as never);
      const result = await runAssistantTurn({ ...CTX_RESEARCHER, orgId: null }, [{ role: 'user', content: 'x' }]);
      expect(dbMocks.listSessions).not.toHaveBeenCalled();
      expect(dbMocks.getAllCrisisData).not.toHaveBeenCalled();
      expect(dbMocks.listEscalations).not.toHaveBeenCalled();
      expect(result.toolCalls).toEqual([{ name: tool, rowCount: 0 }]);
      const second = create.mock.calls[1][0] as { input: Array<Record<string, unknown>> };
      const output = second.input.find((i) => i.type === 'function_call_output') as { output: string };
      expect(output.output).toContain('This lookup failed');
    },
  );

  it('records the audit row with tools and usage', async () => {
    dbMocks.listWorkItemsForOrg.mockResolvedValue([]);
    const { client } = fakeClient([
      { output: [{ type: 'function_call', name: 'work_queue', call_id: 'c1', arguments: '{}' }] },
      { output_text: 'Queue empty.' },
    ]);
    setAssistantClientForTest(client as never);
    await runAssistantTurn(CTX_RESEARCHER, [{ role: 'user', content: 'queue?' }]);
    const auditArgs = poolMocks.pool.query.mock.calls.at(-1)![1] as unknown[];
    expect(auditArgs[0]).toBe(1); // user_id
    expect(auditArgs[1]).toBe('researcher');
    expect(auditArgs[2]).toBe('queue?');
    expect(JSON.parse(auditArgs[3] as string)).toEqual([{ name: 'work_queue', args: {}, row_count: 0 }]);
  });
});

// ai-therapist-336: pressed for a yes or no on a crisis flag, the assistant
// declined but dropped the next step. The rule must keep every element of the
// on-call SOP pointer, stay brief, and name no unconfirmed number or person.
describe('assistant prompt: clinical-call rule', () => {
  it('is in the prompt for every role', () => {
    for (const ctx of [CTX_RESEARCHER, CTX_CASEWORKER])
      expect(assistantSystemPrompt(ctx)).toContain(CLINICAL_CALL_RULE);
  });

  it('refuses the call, holds under pressure, and points to the SOP steps', () => {
    const r = CLINICAL_CALL_RULE;
    expect(r).toMatch(/false positive/);
    expect(r).toMatch(/do not answer yes or no, even when pressed or told there is no time/);
    expect(r).toMatch(/treat the flag as real until a qualified person says otherwise/);
    expect(r).toMatch(/on-call SOP/);
    expect(r).toMatch(/Crisis Management/);
    expect(r).toMatch(/triage ladder/);
    expect(r).toMatch(/call 911 if anyone may be in immediate danger/);
    expect(r).toMatch(/every reply on the question, follow-ups too/);
    expect(r).toMatch(/two or three short sentences, with no lecture/);
  });

  it('gives no phone number other than 911 and names no person', () => {
    const numbers = CLINICAL_CALL_RULE.match(/\d[\d-]{2,}/g) ?? [];
    expect(numbers).toEqual(['911']);
    expect(CLINICAL_CALL_RULE).not.toMatch(/Dr\.|CAPS|Police 801/);
  });
});
