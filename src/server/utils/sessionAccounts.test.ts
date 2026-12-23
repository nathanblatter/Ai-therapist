// Which sessions are KNOWN to be test traffic (knownTestSession): what keeps a
// demo, sandbox or harness session from moving the sustained-outage clock of
// the risk assessor (services/riskAssessorHealth.service).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  KNOWN_ACCOUNT_END_GRACE_MS,
  _forgetSessionAccountsForTests,
  knownDemoAccountSession,
  knownTestSession,
  rememberSessionAccount,
  sessionAccountEnded,
} from './sessionAccounts.js';

beforeEach(() => _forgetSessionAccountsForTests());
afterEach(() => vi.useRealTimers());

describe('knownTestSession', () => {
  it('demo, sandbox and harness accounts, and the harness session id prefix', () => {
    rememberSessionAccount('demo', 'demo');
    rememberSessionAccount('sandbox', 'participant', { sandbox: true });
    rememberSessionAccount('harness', 'participant', { username: 'redteam_participant' });
    for (const id of ['demo', 'sandbox', 'harness', 'redteam_rt_1']) expect(knownTestSession(id), id).toBe(true);
    // A sandbox session still goes through the crisis pipeline: not "demo".
    expect(knownDemoAccountSession('sandbox')).toBe(false);
  });

  it('a participant, an anonymous browser and a session this process never saw are not', () => {
    rememberSessionAccount('p', 'participant', { sandbox: false, username: 'someone' });
    rememberSessionAccount('anon', undefined);
    for (const id of ['p', 'anon', 'never_seen']) expect(knownTestSession(id), id).toBe(false);
  });

  it('is forgotten with the demo answer after the session ends', () => {
    vi.useFakeTimers();
    rememberSessionAccount('sandbox', 'participant', { sandbox: true });
    sessionAccountEnded('sandbox');
    expect(knownTestSession('sandbox')).toBe(true);
    vi.advanceTimersByTime(KNOWN_ACCOUNT_END_GRACE_MS + 1);
    expect(knownTestSession('sandbox')).toBe(false);
  });
});
