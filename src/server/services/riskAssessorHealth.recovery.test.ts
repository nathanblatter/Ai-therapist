// The assessor-recovery hook (harness PRD S5): unknownTurnRescore.service is
// told when the assessor is seen working again after a failure, so the turns
// it could not score are scored without waiting for the periodic sweep. The
// hook must not change anything else the tracker does
// (riskAssessorHealth.service.test.ts runs unchanged) and must not throw into
// the scoring path.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { OpenAIErrorInfo } from '../utils/openaiErrors.js';

vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ reportRiskAssessorOutage: vi.fn(async () => true) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));

const { noteAssessorFailure, noteAssessorSuccess, onAssessorRecovered, _resetAssessorHealthForTests } = await import(
  './riskAssessorHealth.service.js'
);

const TIMEOUT: OpenAIErrorInfo = { kind: 'timeout', code: null, status: null, retryAfterMs: null };

beforeEach(() => {
  _resetAssessorHealthForTests();
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
});

describe('onAssessorRecovered', () => {
  it('is not called for a success with no failure before it (every ordinary turn)', () => {
    const listener = vi.fn();
    onAssessorRecovered(listener);
    noteAssessorSuccess();
    noteAssessorSuccess();
    expect(listener).not.toHaveBeenCalled();
  });

  it('is called once on the first success after a single failure (no incident needed)', async () => {
    const listener = vi.fn();
    onAssessorRecovered(listener);
    await noteAssessorFailure('sess-a', TIMEOUT);
    expect(listener).not.toHaveBeenCalled();
    noteAssessorSuccess();
    expect(listener).toHaveBeenCalledTimes(1);
    noteAssessorSuccess();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('is called again after the next outage', async () => {
    const listener = vi.fn();
    onAssessorRecovered(listener);
    await noteAssessorFailure('sess-a', TIMEOUT);
    await noteAssessorFailure('sess-b', TIMEOUT);
    noteAssessorSuccess();
    await noteAssessorFailure('sess-c', TIMEOUT);
    noteAssessorSuccess();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('a listener that throws does not break the tracker or the other listeners', async () => {
    const other = vi.fn();
    onAssessorRecovered(() => {
      throw new Error('listener exploded');
    });
    onAssessorRecovered(other);
    await noteAssessorFailure('sess-a', TIMEOUT);
    expect(() => noteAssessorSuccess()).not.toThrow();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('registering the same listener twice calls it once', async () => {
    const listener = vi.fn();
    onAssessorRecovered(listener);
    onAssessorRecovered(listener);
    await noteAssessorFailure('sess-a', TIMEOUT);
    noteAssessorSuccess();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
