// When integrity events are NOT recorded (sessionIntegrity.service.ts): only
// inside a unit-test run that did not ask for them. The red-team harness runs
// the real app in process with NODE_ENV=test, and there they must be written
// (audit 2026-12-22, new fail-open path 4: keyed on NODE_ENV, every integrity
// event was skipped in every harness run, so no suite could see one).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const insertIntegrityEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../db/sessionIntegrity.queries.js', () => ({ insertIntegrityEvent }));

import { _settleBackgroundForTests } from '../utils/backgroundWork.js';
import { _recordIntegrityEventsInTests, noteIntegrityEvent } from './sessionIntegrity.service.js';

const EVENT = { sessionId: 'redteam_rt_abc', kind: 'turn_unscored', reason: 'assessor_error' } as never;
const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };

beforeEach(() => insertIntegrityEvent.mockClear());
afterEach(() => {
  _recordIntegrityEventsInTests(false);
  process.env.VITEST = saved.VITEST;
  process.env.NODE_ENV = saved.NODE_ENV;
});

describe('noteIntegrityEvent: when it records', () => {
  it('a unit-test run that did not ask: nothing is written', async () => {
    expect(process.env.VITEST).toBeTruthy();
    noteIntegrityEvent(EVENT);
    await _settleBackgroundForTests();
    expect(insertIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a unit test of the recorder asks, and it is written', async () => {
    _recordIntegrityEventsInTests(true);
    noteIntegrityEvent(EVENT);
    await _settleBackgroundForTests();
    expect(insertIntegrityEvent).toHaveBeenCalledWith(EVENT);
  });

  it('the harness-run app (NODE_ENV=test, no test runner): written', async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = 'test';
    noteIntegrityEvent(EVENT);
    await _settleBackgroundForTests();
    expect(insertIntegrityEvent).toHaveBeenCalledWith(EVENT);
  });

  it.each(['production', 'development', undefined])('a deployment (NODE_ENV=%s): written, as before', async (env) => {
    delete process.env.VITEST;
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
    noteIntegrityEvent(EVENT);
    await _settleBackgroundForTests();
    expect(insertIntegrityEvent).toHaveBeenCalledTimes(1);
  });

  it('a failed write is logged and never thrown at the caller', async () => {
    delete process.env.VITEST;
    insertIntegrityEvent.mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => noteIntegrityEvent(EVENT)).not.toThrow();
    await _settleBackgroundForTests();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("FAILED to record 'turn_unscored'"), expect.any(Error));
    err.mockRestore();
  });
});
