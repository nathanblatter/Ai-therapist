// Redaction failures are loud (ai-therapist-485). Drives the real
// redactSession with the real health tracker and a provider that fails the
// way it did from 2026-12-11 (404, model shut down, ai-therapist-481): a run
// of failures across sessions is ONE admin alert and a degraded reading, the
// sweep re-trying the same session never makes an incident, the next success
// is ONE recovery notice, and no alert carries transcript text or pages.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  pending: [] as Array<{ message_id: number; content: string }>,
  fail: null as null | (() => Error),
}));

vi.mock('../config/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string) =>
      /^\s*SELECT/i.test(sql) ? { rows: state.pending } : { rows: [], rowCount: 1 },
    ),
  },
}));
vi.mock('./redaction.service.js', () => ({
  redactPHIBatch: vi.fn(async (items: Array<{ id: number; content: string }>) => {
    if (state.fail) throw state.fail();
    return new Map(items.map((i) => [i.id, `[redacted ${i.id}]`]));
  }),
}));
vi.mock('./redactionVerifier.service.js', () => ({ verifyRedactedMessages: vi.fn(async () => undefined) }));
vi.mock('./allianceRating.service.js', () => ({ maybeRateAllianceForSession: vi.fn(async () => undefined) }));
vi.mock('./sessionFeatures.service.js', () => ({ maybeExtractFeaturesForSession: vi.fn(async () => undefined) }));
vi.mock('./harnessPostSession.service.js', () => ({ shouldSkipPostSessionWork: vi.fn(async () => false) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
// Nothing in this path may page or text anyone.
const { pageMock } = vi.hoisted(() => ({ pageMock: vi.fn() }));
vi.mock('./crisisAlert.service.js', () => ({
  reportRiskAssessorOutage: pageMock,
  sendCrisisAlert: pageMock,
  reportOpenAIQuotaExhausted: pageMock,
}));

const { redactSession } = await import('./sessionRedaction.service.js');
const { redactionHealthSnapshot, _resetRedactionHealthForTests, SUSTAINED_FAILED_SESSIONS } = await import(
  './redactionHealth.service.js'
);

const SECRET_TEXT = 'My name is Daniel Okafor and I live on 12 Elm Street';

/** The shape of the SDK error the redaction job saw (APIError duck type). */
function modelGone(): Error {
  return Object.assign(
    new Error(
      '404 The model `gpt-5` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations',
    ),
    { status: 404, code: 'model_not_found', type: 'invalid_request_error' },
  );
}

const emitMock = vi.fn();
// A system alert goes to each researcher room in turn (utils/researcherRooms.ts);
// these tests count alerts, so they watch one room, the irb-study one.
const toMock = vi.fn((room: string) => ({ emit: room === 'admin-broadcast' ? emitMock : vi.fn() }));
const events = (name: string) => emitMock.mock.calls.filter((c) => c[0] === name);

beforeEach(() => {
  _resetRedactionHealthForTests();
  vi.clearAllMocks();
  state.pending = [{ message_id: 1, content: SECRET_TEXT }];
  state.fail = null;
  (global as unknown as { io: unknown }).io = { to: toMock };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('redaction failures are loud and deduplicated', () => {
  it('a week of provider failures across many sessions is one alert and one recovery notice', async () => {
    state.fail = modelGone;
    // Many sessions end, and the 15-minute sweep re-runs each of them.
    for (let tick = 0; tick < 5; tick++) {
      for (let s = 0; s < 10; s++) await redactSession(`sess_${s}`);
    }

    expect(events('system:redaction-degraded')).toHaveLength(1);
    expect(toMock).toHaveBeenCalledWith('admin-broadcast');
    const [, payload] = events('system:redaction-degraded')[0];
    expect(payload).toMatchObject({
      component: 'session_redaction',
      reason: 'other',
      status: 404,
      code: 'model_not_found',
      failedSessions: SUSTAINED_FAILED_SESSIONS,
    });

    const snap = redactionHealthSnapshot();
    expect(snap.status).toBe('degraded');
    expect(snap.consecutiveFailures).toBe(50);
    expect(snap.failedSessions).toBe(10);
    expect(snap.lastError).toEqual({ kind: 'other', status: 404, code: 'model_not_found' });

    // Recovery: the next job that runs closes it, once.
    state.fail = null;
    await redactSession('sess_0');
    await redactSession('sess_1');
    expect(events('system:redaction-restored')).toHaveLength(1);
    expect(events('system:redaction-restored')[0][1]).toMatchObject({ failures: 50, failedSessions: 10 });
    expect(redactionHealthSnapshot().status).toBe('ok');

    expect(pageMock).not.toHaveBeenCalled();
  });

  it('never puts transcript text or the provider message into an alert', async () => {
    state.fail = modelGone;
    await redactSession('sess_a');
    await redactSession('sess_b');
    state.fail = null;
    await redactSession('sess_c');

    const sent = JSON.stringify(emitMock.mock.calls);
    expect(sent).not.toContain('Okafor');
    expect(sent).not.toContain('Elm Street');
    expect(sent).not.toContain('deprecated');
    expect(sent).not.toContain('sess_a');
    expect(JSON.stringify(redactionHealthSnapshot())).not.toContain('deprecated');
  });

  it('the sweep re-running ONE stuck session is not an incident (it shows as backlog instead)', async () => {
    state.fail = modelGone;
    for (let tick = 0; tick < 6; tick++) await redactSession('sess_stuck');
    expect(events('system:redaction-degraded')).toHaveLength(0);
    expect(redactionHealthSnapshot()).toMatchObject({ status: 'ok', consecutiveFailures: 6, failedSessions: 1 });
  });

  it('a success between failures resets the run: alternating failures never open an incident', async () => {
    for (let s = 0; s < 6; s++) {
      state.fail = s % 2 === 0 ? modelGone : null;
      await redactSession(`sess_${s}`);
    }
    expect(events('system:redaction-degraded')).toHaveLength(0);
    expect(events('system:redaction-restored')).toHaveLength(0);
  });

  it('a session with nothing to redact touches no health state', async () => {
    state.pending = [];
    state.fail = modelGone;
    await redactSession('sess_empty');
    expect(redactionHealthSnapshot().consecutiveFailures).toBe(0);
  });

  it('a second outage after recovery is alerted again', async () => {
    state.fail = modelGone;
    await redactSession('a');
    await redactSession('b');
    state.fail = null;
    await redactSession('c');
    state.fail = modelGone;
    await redactSession('d');
    await redactSession('e');
    expect(events('system:redaction-degraded')).toHaveLength(2);
    expect(events('system:redaction-restored')).toHaveLength(1);
  });
});
