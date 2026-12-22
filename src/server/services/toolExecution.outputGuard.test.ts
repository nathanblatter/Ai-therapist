// The output content guard on the chat path's tool executor (audit row 20,
// ai-therapist-490). Off: an artefact tool runs and is logged exactly as it
// was. On: a held call is never run, is answered as a refusal, and opens no
// overlay.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertMessagesBatch: vi.fn(),
  insertToolInvocation: vi.fn(),
  executeTool: vi.fn(),
  broadcast: vi.fn(),
  enforceToolArtefact: vi.fn(),
  shadowToolArtefact: vi.fn(),
}));
vi.mock('../db/index.js', () => ({
  insertMessagesBatch: mocks.insertMessagesBatch,
  insertToolInvocation: mocks.insertToolInvocation,
}));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({ toolRegistry: { executeTool: mocks.executeTool } }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: mocks.broadcast }));
vi.mock('./outputContentGuard.service.js', () => ({
  enforceToolArtefact: mocks.enforceToolArtefact,
  shadowToolArtefact: mocks.shadowToolArtefact,
}));

import { executeLoggedToolCall } from './toolExecution.helpers.js';
import { chatOverlayEvent } from './toolOverlays.js';
import { _setOutputGuardForTests, _setOutputGuardShadowForTests } from '../utils/outputGuardSwitch.js';
import { OVERLAY_NOT_SHOWN_NOTE } from '../../shared/toolOverlayPolicy.js';

const WORKSHEET = { title: 'Evening plan', intro: 'Steps for tonight', sections: [] };
const rows = () => mocks.insertMessagesBatch.mock.calls.flatMap((c) => c[0] as Array<Record<string, unknown>>);
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.insertMessagesBatch.mockResolvedValue([{ message_id: 1 }]);
  mocks.insertToolInvocation.mockResolvedValue(undefined);
  mocks.broadcast.mockResolvedValue(undefined);
  mocks.executeTool.mockResolvedValue({ success: true, instance_id: 7 });
  mocks.enforceToolArtefact.mockResolvedValue({ held: false });
  (global as unknown as { io: unknown }).io = { to: () => ({ emit: vi.fn() }) };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  _setOutputGuardForTests(false);
  _setOutputGuardShadowForTests(false);
});
afterEach(() => {
  (global as unknown as { io: unknown }).io = undefined;
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
  vi.restoreAllMocks();
});

describe('guard OFF', () => {
  it('both switches off: an artefact tool runs like any other tool and the guard is never touched', async () => {
    const executed = await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');
    await settle();
    expect(executed).toEqual({ result: { success: true, instance_id: 7 }, success: true, timedOut: false });
    expect(mocks.enforceToolArtefact).not.toHaveBeenCalled();
    // No shadow screen is even started: nothing can make a moderation call.
    expect(mocks.shadowToolArtefact).not.toHaveBeenCalled();
  });

  it('shadow calls ON: runs and is logged exactly like any other tool; the guard only records', async () => {
    _setOutputGuardShadowForTests(true);
    const executed = await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');
    const artefactRows = rows();
    await settle();

    mocks.insertMessagesBatch.mockClear();
    mocks.executeTool.mockResolvedValue({ success: true, instance_id: 7 });
    const baseline = await executeLoggedToolCall('sess', 'find_worksheet', WORKSHEET, 'call_1');

    expect(executed).toEqual(baseline);
    expect(executed).toEqual({ result: { success: true, instance_id: 7 }, success: true, timedOut: false });
    // Same rows, apart from the tool's own name.
    const renamed = JSON.parse(JSON.stringify(rows()).replaceAll('find_worksheet', 'create_custom_worksheet'));
    expect(artefactRows).toEqual(renamed);
    expect(mocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(mocks.shadowToolArtefact).toHaveBeenCalledTimes(1);
    expect(mocks.shadowToolArtefact).toHaveBeenCalledWith('sess', 'create_custom_worksheet', WORKSHEET);
  });

  it('a shadow screen that throws changes nothing', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.shadowToolArtefact.mockImplementation(() => {
      throw new Error('guard broke');
    });
    const executed = await executeLoggedToolCall('sess', 'assign_practice', { title: 'Walk' }, 'call_2');
    await settle();
    expect(executed.success).toBe(true);
    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
  });

  it('a tool that is not an artefact never reaches the guard', async () => {
    await executeLoggedToolCall('sess', 'show_resource_card', {}, 'call_3');
    await executeLoggedToolCall('sess', 'run_risk_check', { step: 'ideation' }, 'call_4');
    await settle();
    expect(mocks.shadowToolArtefact).not.toHaveBeenCalled();
    expect(mocks.enforceToolArtefact).not.toHaveBeenCalled();
  });
});

describe('switch ON', () => {
  beforeEach(() => _setOutputGuardForTests(true));

  it('a clean artefact runs', async () => {
    const executed = await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');
    expect(mocks.enforceToolArtefact).toHaveBeenCalledWith('sess', 'create_custom_worksheet', WORKSHEET, 'chat');
    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
    expect(executed.success).toBe(true);
  });

  it('a held artefact is never run: nothing is stored, the model gets a refusal, and no overlay opens', async () => {
    mocks.enforceToolArtefact.mockResolvedValue({ held: true });
    const executed = await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');

    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.insertToolInvocation).not.toHaveBeenCalled();
    expect(executed).toEqual({
      result: { success: false, error: OVERLAY_NOT_SHOWN_NOTE },
      success: true,
      timedOut: false,
    });
    expect(chatOverlayEvent('create_custom_worksheet', WORKSHEET, executed)).toBeNull();
    expect(rows().map((r) => (r.metadata as { status: string }).status)).toEqual([
      'held_by_output_guard',
      'held_by_output_guard',
    ]);
  });

  it('a held call: the arguments are in NO transcript row and NO staff event; a marker and a hash stand in', async () => {
    // A participant reads their own message rows whole (GET /api/sessions/:id),
    // and the staff event carried the same arguments.
    const secret = 'TEXT THE GUARD HELD BACK';
    const args = { title: 'Evening plan', intro: secret, sections: [{ label: secret }] };
    const order: string[] = [];
    mocks.enforceToolArtefact.mockImplementation(async () => {
      order.push('screen');
      return { held: true };
    });
    mocks.insertMessagesBatch.mockImplementation(async () => {
      order.push('row');
      return [];
    });
    await executeLoggedToolCall('sess', 'create_custom_worksheet', args, 'call_1');
    await settle();

    // Screened before anything was written or announced.
    expect(order[0]).toBe('screen');
    expect(JSON.stringify(mocks.insertMessagesBatch.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(mocks.insertMessagesBatch.mock.calls)).not.toContain('Evening plan');
    expect(JSON.stringify(mocks.broadcast.mock.calls)).not.toContain(secret);
    const [callRow] = rows();
    expect(callRow.message_type).toBe('tool_call');
    expect(callRow.metadata).toEqual({
      tool_name: 'create_custom_worksheet',
      call_id: 'call_1',
      arguments: { withheld_by: 'output_content_guard', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      status: 'held_by_output_guard',
      channel: 'chat',
    });
    const staff = mocks.broadcast.mock.calls.filter((c) => c[1] === 'sideband:tool-call').map((c) => c[2]);
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({
      toolName: 'create_custom_worksheet',
      argsWithheld: true,
      status: 'held_by_output_guard',
    });
    expect(staff[0]).not.toHaveProperty('args');
  });

  it('a call the screen passes is logged with its arguments, as always, AFTER the screen', async () => {
    const order: string[] = [];
    mocks.enforceToolArtefact.mockImplementation(async () => {
      order.push('screen');
      return { held: false };
    });
    mocks.insertMessagesBatch.mockImplementation(async () => {
      order.push('row');
      return [];
    });
    await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');
    expect(order.slice(0, 2)).toEqual(['screen', 'row']);
    expect((rows()[0].metadata as { arguments: unknown }).arguments).toEqual(WORKSHEET);
  });

  it.each([
    ['set_session_goal', { goal: 'Sleep by midnight' }],
    ['remember_this', { fact: 'Has a sister' }],
  ])('%s is gated too', async (tool, args) => {
    mocks.enforceToolArtefact.mockResolvedValue({ held: true });
    const executed = await executeLoggedToolCall('sess', tool, args, 'call_9');
    expect(mocks.enforceToolArtefact).toHaveBeenCalledWith('sess', tool, args, 'chat');
    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(executed.result).toEqual({ success: false, error: OVERLAY_NOT_SHOWN_NOTE });
  });

  it('held never opens an overlay for any artefact tool the chat client renders', async () => {
    const held = { result: { success: false, error: OVERLAY_NOT_SHOWN_NOTE }, success: true, timedOut: false };
    for (const name of ['create_custom_worksheet', 'show_journaling_prompt', 'display_session_recap']) {
      expect(chatOverlayEvent(name, {}, held), name).toBeNull();
    }
  });

  it('FAILS CLOSED when the gate itself breaks: a worksheet is held; a safety plan still runs', async () => {
    mocks.enforceToolArtefact.mockRejectedValue(new Error('guard broke'));
    const worksheet = await executeLoggedToolCall('sess', 'create_custom_worksheet', WORKSHEET, 'call_1');
    expect(worksheet.result).toEqual({ success: false, error: OVERLAY_NOT_SHOWN_NOTE });
    expect(mocks.executeTool).not.toHaveBeenCalled();

    const plan = await executeLoggedToolCall('sess', 'create_safety_plan', { warning_signs: ['x'] }, 'call_2');
    expect(plan.success).toBe(true);
    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
  });

  it('a tool that is not an artefact is not screened', async () => {
    await executeLoggedToolCall('sess', 'escalate_to_human', { urgency: 'high' }, 'call_5');
    expect(mocks.enforceToolArtefact).not.toHaveBeenCalled();
    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
  });
});
