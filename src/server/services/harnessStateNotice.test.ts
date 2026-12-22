// The harness-state staff notice has its own event. Nothing but the paging
// layer may send `session:page-decision`: the dashboards hold ONE sticky
// paging notice, and anything else sent on that event replaces "page NOT
// sent" or "NOT RECORDED" (the defect fixed in PR #189).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

const m = vi.hoisted(() => ({ emit: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.emit }));

import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { HARNESS_STATE_EVENT, HARNESS_STATE_STATUSES, harnessStateLine } from '../../shared/harnessStateNotice.js';
import { staffFeedOperationalLine } from '../../shared/staffFeed.js';

const SERVER_ROOT = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe('harness-state staff notice', () => {
  beforeEach(() => {
    m.emit.mockClear();
    (globalThis as { io?: unknown }).io = {};
  });

  it('is sent on its own event, with a status code and the message', () => {
    emitHarnessStateNotice('s1', 'corrected', 'Correction: ...');
    expect(m.emit).toHaveBeenCalledTimes(1);
    const [, event, payload, sessionId] = m.emit.mock.calls[0];
    expect(event).toBe(HARNESS_STATE_EVENT);
    expect(event).not.toBe('session:page-decision');
    expect(sessionId).toBe('s1');
    expect(payload).toMatchObject({
      sessionId: 's1',
      status: 'corrected',
      message: 'Correction: ...',
      riskScore: null,
    });
    // Nothing the paging notice reads as a paging outcome.
    expect(payload).not.toHaveProperty('outcome');
  });

  it('never throws: no socket server, or a broadcast that fails', async () => {
    (globalThis as { io?: unknown }).io = undefined;
    expect(() => emitHarnessStateNotice('s1', 'unmonitored', 'x')).not.toThrow();
    expect(m.emit).not.toHaveBeenCalled();
    (globalThis as { io?: unknown }).io = {};
    m.emit.mockRejectedValueOnce(new Error('down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => emitHarnessStateNotice('s1', 'unmonitored', 'x')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('has a fixed operational line for every status, and one for a status it does not know', () => {
    for (const status of Object.keys(HARNESS_STATE_STATUSES)) {
      const line = staffFeedOperationalLine(HARNESS_STATE_EVENT, { sessionId: 's1', status });
      expect(line).toBe(harnessStateLine(status));
      expect(line.length).toBeGreaterThan(20);
    }
    expect(staffFeedOperationalLine(HARNESS_STATE_EVENT, { sessionId: 's1', status: 'later_status' })).toBe(
      'Session safety state changed. Review the session.',
    );
    expect(staffFeedOperationalLine(HARNESS_STATE_EVENT, { sessionId: 's1', status: 'a sentence someone said' })).toBe(
      'Session safety state changed. Review the session.',
    );
  });

  it('is safety-critical by its name', async () => {
    const actual = await vi.importActual<typeof import('../utils/adminBroadcast.js')>('../utils/adminBroadcast.js');
    expect(actual.isSafetyCriticalEvent(HARNESS_STATE_EVENT)).toBe(true);
  });

  it("only the paging layer sends 'session:page-decision'", () => {
    const senders = sourceFiles(SERVER_ROOT)
      .filter((file) =>
        /broadcastAdminEvent(?:ForSession)?\(\s*[\w.]+,\s*'session:page-decision'/.test(readFileSync(file, 'utf8')),
      )
      .map((file) => relative(SERVER_ROOT, file));
    expect(senders).toEqual(['services/crisisPaging.service.ts']);
  });
});
