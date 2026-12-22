// The video prototype's server side (stage only, not part of the study):
// the three locks, the fail-safe cached switch, the grant's steps and what is
// recorded, and that a clinical steer ends a grant.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  participantSwitchEnabled: vi.fn(),
  insertClientEvent: vi.fn(),
  hasEmittedRiskResources: vi.fn(),
  getAiModel: vi.fn(),
  appendThinking: vi.fn(),
  isConnected: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('./participantExperience.service.js', () => ({ participantSwitchEnabled: m.participantSwitchEnabled }));
vi.mock('../db/clientEvents.queries.js', () => ({ insertClientEvent: m.insertClientEvent }));
vi.mock('./crisisResources.js', () => ({ hasEmittedRiskResources: m.hasEmittedRiskResources }));
vi.mock('../db/index.js', () => ({ getAiModel: m.getAiModel }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { appendThinking: m.appendThinking, isConnected: m.isConnected },
}));

import {
  VIDEO_SWITCH_CACHE_MS,
  _resetVideoPrototypeForTests,
  forgetVideoCall,
  handleVideoGrantEvent,
  isPrototypeAccount,
  isStageDeployment,
  noteClinicalSteer,
  registerVideoCall,
  videoGrantPhase,
  videoPrototypeDecision,
  videoPrototypeOpen,
  videoSwitchEnabled,
} from './videoPrototype.service.js';
import {
  VIDEO_GRANT_END_EVENT,
  VIDEO_GRANT_REASONS,
  VIDEO_INPUT_PROTOTYPE_CONFIG_KEY,
  VIDEO_MODEL_NOTE_OFF,
  VIDEO_MODEL_NOTE_ON,
} from '../../shared/videoPrototype.js';

const STAGE = { DEMO_SITE: 'true' } as NodeJS.ProcessEnv;
const PROD = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
const SANDBOX = { userId: 7, userRole: 'participant', isSandbox: true };
const DEMO = { userId: 8, userRole: 'demo' };
const PARTICIPANT = { userId: 9, userRole: 'participant', isSandbox: false };
const SID = 'live_abc';

/** Which switches are on. */
let switches: Record<string, boolean>;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  _resetVideoPrototypeForTests();
  switches = { [VIDEO_INPUT_PROTOTYPE_CONFIG_KEY]: true, perception_indicator: true };
  m.participantSwitchEnabled.mockImplementation(async (key: string) => switches[key] === true);
  m.insertClientEvent.mockResolvedValue(undefined);
  m.hasEmittedRiskResources.mockReturnValue(false);
  m.getAiModel.mockResolvedValue('gpt-live-1.2');
  m.appendThinking.mockResolvedValue(undefined);
  m.isConnected.mockReturnValue(true);
  vi.stubEnv('DEMO_SITE', 'true');
  vi.stubEnv('SIDEBAND_ENABLED', '');
  (globalThis as unknown as { io: unknown }).io = { to: () => ({ emit: m.emit }) };
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as unknown as { io?: unknown }).io;
});

describe('lock 1: the deployment is stage', () => {
  it('only a literal DEMO_SITE=true', () => {
    expect(isStageDeployment(STAGE)).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      expect(isStageDeployment({ DEMO_SITE: value } as NodeJS.ProcessEnv), String(value)).toBe(false);
    }
    expect(isStageDeployment(PROD)).toBe(false);
  });
});

describe('lock 3: the account', () => {
  it('a signed-in demo or sandbox account, and nobody else', () => {
    expect(isPrototypeAccount(SANDBOX)).toBe(true);
    expect(isPrototypeAccount(DEMO)).toBe(true);
    expect(isPrototypeAccount(PARTICIPANT)).toBe(false);
    expect(isPrototypeAccount({ userId: 3, userRole: 'participant' })).toBe(false);
    // Staff roles are not test accounts: staff test with a sandbox account.
    for (const role of ['researcher', 'therapist', 'caseworker']) {
      expect(isPrototypeAccount({ userId: 4, userRole: role }), role).toBe(false);
    }
    // Anonymous: nothing says it is a test account.
    expect(isPrototypeAccount({ userRole: 'demo' })).toBe(false);
    expect(isPrototypeAccount({ isSandbox: true })).toBe(false);
    expect(isPrototypeAccount({})).toBe(false);
    expect(isPrototypeAccount(null)).toBe(false);
    expect(isPrototypeAccount(undefined)).toBe(false);
    // Only a literal true.
    expect(isPrototypeAccount({ userId: 5, isSandbox: 'true' as unknown as boolean })).toBe(false);
  });
});

describe('lock 2: the switch, fail-safe and cached', () => {
  it('reads the video_input_prototype row', async () => {
    expect(await videoSwitchEnabled()).toBe(true);
    expect(m.participantSwitchEnabled).toHaveBeenCalledWith('video_input_prototype');
  });

  it('off (the seeded value, an absent row, a malformed value) is off', async () => {
    switches[VIDEO_INPUT_PROTOTYPE_CONFIG_KEY] = false;
    expect(await videoSwitchEnabled()).toBe(false);
  });

  it('a read that throws is off', async () => {
    m.participantSwitchEnabled.mockRejectedValue(new Error('db down'));
    expect(await videoSwitchEnabled()).toBe(false);
  });

  it('one reading is reused for the cache window, then read again', async () => {
    const t0 = Date.now();
    expect(await videoSwitchEnabled(t0)).toBe(true);
    switches[VIDEO_INPUT_PROTOTYPE_CONFIG_KEY] = false;
    expect(await videoSwitchEnabled(t0 + VIDEO_SWITCH_CACHE_MS - 1)).toBe(true);
    expect(m.participantSwitchEnabled).toHaveBeenCalledTimes(1);
    expect(await videoSwitchEnabled(Date.now() + VIDEO_SWITCH_CACHE_MS + 1)).toBe(false);
    expect(m.participantSwitchEnabled).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share one read', async () => {
    const all = await Promise.all([videoSwitchEnabled(), videoSwitchEnabled(), videoSwitchEnabled()]);
    expect(all).toEqual([true, true, true]);
    expect(m.participantSwitchEnabled).toHaveBeenCalledTimes(1);
  });
});

describe('the three-lock matrix', () => {
  const cases = [
    { stage: true, on: true, account: SANDBOX, open: true, closedBy: null },
    { stage: true, on: true, account: DEMO, open: true, closedBy: null },
    { stage: false, on: true, account: SANDBOX, open: false, closedBy: 'stage' },
    { stage: true, on: false, account: SANDBOX, open: false, closedBy: 'switch' },
    { stage: true, on: true, account: PARTICIPANT, open: false, closedBy: 'account' },
    { stage: false, on: false, account: SANDBOX, open: false, closedBy: 'stage' },
    { stage: false, on: true, account: PARTICIPANT, open: false, closedBy: 'stage' },
    { stage: true, on: false, account: PARTICIPANT, open: false, closedBy: 'account' },
    { stage: false, on: false, account: PARTICIPANT, open: false, closedBy: 'stage' },
  ] as const;

  it.each(cases)('stage=$stage switch=$on account=$account.userRole/$account.isSandbox -> open=$open', async (c) => {
    switches[VIDEO_INPUT_PROTOTYPE_CONFIG_KEY] = c.on;
    const decision = await videoPrototypeDecision(c.account, { env: c.stage ? STAGE : PROD });
    expect(decision).toEqual({ open: c.open, closedBy: c.closedBy });
  });

  it('outside stage nothing is read at all: no switch, no model', async () => {
    expect(await videoPrototypeOpen(SANDBOX, { env: PROD })).toBe(false);
    expect(m.participantSwitchEnabled).not.toHaveBeenCalled();
    expect(m.getAiModel).not.toHaveBeenCalled();
  });

  it('a study participant on stage: nothing is read either', async () => {
    expect(await videoPrototypeOpen(PARTICIPANT, { env: STAGE })).toBe(false);
    expect(m.participantSwitchEnabled).not.toHaveBeenCalled();
  });

  it('preconditions, each closed by default: the indicator, a video-capable model, the sideband', async () => {
    switches.perception_indicator = false;
    expect(await videoPrototypeDecision(SANDBOX, { env: STAGE })).toEqual({
      open: false,
      closedBy: 'perception_indicator',
    });
    switches.perception_indicator = true;
    for (const model of ['gpt-live-1.1', 'gpt-live-1', 'gpt-live-1.3', 'grok-voice-1', '']) {
      expect(await videoPrototypeDecision(SANDBOX, { env: STAGE, aiModel: model }), model).toEqual({
        open: false,
        closedBy: 'voice_model',
      });
    }
    expect(
      await videoPrototypeDecision(SANDBOX, { env: { ...STAGE, SIDEBAND_ENABLED: 'false' } as NodeJS.ProcessEnv }),
    ).toEqual({ open: false, closedBy: 'sideband' });
  });

  it('anything that throws while deciding is closed', async () => {
    m.getAiModel.mockRejectedValue(new Error('db down'));
    expect(await videoPrototypeOpen(SANDBOX, { env: STAGE })).toBe(false);
  });
});

describe('a grant, step by step', () => {
  const step = (event: Parameters<typeof handleVideoGrantEvent>[0]['event'], reason?: unknown, session = SANDBOX) =>
    handleVideoGrantEvent({ session, sessionId: SID, event, reason });
  const kinds = () => m.insertClientEvent.mock.calls.map((c) => (c[0] as { kind: string }).kind);

  it('a call video was not negotiated for gets nothing, and nothing is recorded', async () => {
    for (const event of ['offered', 'accepted', 'started', 'declined', 'stopped'] as const) {
      expect(await step(event)).toEqual({ allowed: false, recorded: false });
    }
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it('offered, accepted, started, stopped: each recorded, in order, with the session and the account', async () => {
    registerVideoCall(SID);
    expect(await step('offered')).toEqual({ allowed: true, recorded: true });
    expect(await step('accepted')).toEqual({ allowed: true, recorded: true });
    expect(await step('started')).toEqual({ allowed: true, recorded: true });
    expect(videoGrantPhase(SID)).toBe('on');
    expect(await step('stopped', 'exercise_end')).toEqual({ allowed: true, recorded: true });
    expect(videoGrantPhase(SID)).toBe('none');
    expect(m.insertClientEvent.mock.calls.map((c) => c[0])).toEqual([
      { sessionId: SID, userId: 7, kind: 'video_grant_offered', detail: null, userAgent: null },
      { sessionId: SID, userId: 7, kind: 'video_grant_accepted', detail: null, userAgent: null },
      { sessionId: SID, userId: 7, kind: 'video_grant_started', detail: null, userAgent: null },
      { sessionId: SID, userId: 7, kind: 'video_grant_stopped', detail: { reason: 'exercise_end' }, userAgent: null },
    ]);
  });

  it('declined is recorded and leaves no grant', async () => {
    registerVideoCall(SID);
    await step('offered');
    expect(await step('declined', 'participant_declined')).toEqual({ allowed: true, recorded: true });
    expect(kinds()).toEqual(['video_grant_offered', 'video_grant_declined']);
    expect(videoGrantPhase(SID)).toBe('none');
    // No camera step is possible after a no.
    expect(await step('accepted')).toEqual({ allowed: false, recorded: false });
    expect(await step('started')).toEqual({ allowed: false, recorded: false });
  });

  it('steps out of order are refused: no start without an accept, no accept without an offer', async () => {
    registerVideoCall(SID);
    expect(await step('started')).toEqual({ allowed: false, recorded: false });
    expect(await step('accepted')).toEqual({ allowed: false, recorded: false });
    await step('offered');
    expect(await step('started')).toEqual({ allowed: false, recorded: false });
    expect(kinds()).toEqual(['video_grant_offered']);
  });

  it('what is stored is an event name and at most a reason from the list: nothing else a browser sends gets in', async () => {
    registerVideoCall(SID);
    await step('offered');
    await step('accepted');
    await step('started');
    await step('stopped', { reason: 'safety', image: 'data:image/png;base64,AAAA', note: 'looked upset' });
    const stopped = m.insertClientEvent.mock.calls.at(-1)![0] as { detail: unknown };
    // Not a reason from the list: stored as the generic 'error', never as given.
    expect(stopped.detail).toEqual({ reason: 'error' });
    await step('offered');
    await step('declined', 'the participant looked tired');
    expect((m.insertClientEvent.mock.calls.at(-1)![0] as { detail: unknown }).detail).toEqual({
      reason: 'participant_declined',
    });
    for (const call of m.insertClientEvent.mock.calls) {
      const row = call[0] as { detail: { reason?: string } | null };
      expect(Object.keys(row.detail ?? {}).every((k) => k === 'reason')).toBe(true);
      if (row.detail) expect(VIDEO_GRANT_REASONS).toContain(row.detail.reason);
    }
  });

  it('every lock is checked again at each step: a lock that closes mid-grant stops the next step', async () => {
    registerVideoCall(SID);
    await step('offered');
    // The account is no longer a test account (signed out and in as a participant).
    expect(await step('accepted', undefined, PARTICIPANT)).toEqual({ allowed: false, recorded: false });
    expect(videoGrantPhase(SID)).toBe('none');

    await step('offered');
    await step('accepted');
    vi.stubEnv('DEMO_SITE', 'false');
    expect(await step('started')).toEqual({ allowed: false, recorded: false });
    // The browser then reports the stop, and that is recorded.
    expect(await step('stopped', 'server_refused')).toEqual({ allowed: true, recorded: true });
    expect(kinds().at(-1)).toBe('video_grant_stopped');
  });

  it('a stop is never refused, whatever the locks say', async () => {
    registerVideoCall(SID);
    await step('offered');
    await step('accepted');
    await step('started');
    vi.stubEnv('DEMO_SITE', 'false');
    switches[VIDEO_INPUT_PROTOTYPE_CONFIG_KEY] = false;
    expect(await step('stopped', 'participant_stopped', PARTICIPANT)).toEqual({ allowed: true, recorded: true });
  });

  it('a risk signal on the call: no grant is offered', async () => {
    registerVideoCall(SID);
    m.hasEmittedRiskResources.mockReturnValue(true);
    expect(await step('offered')).toEqual({ allowed: false, recorded: false });
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it('a new offer while the server still holds an open grant closes that one on the record first', async () => {
    registerVideoCall(SID);
    await step('offered');
    await step('accepted');
    await step('started');
    expect(await step('offered')).toEqual({ allowed: true, recorded: true });
    expect(kinds().slice(-2)).toEqual(['video_grant_stopped', 'video_grant_offered']);
  });

  it('a row that cannot be written is said so (recorded: false) and logged, and the step still answers', async () => {
    registerVideoCall(SID);
    m.insertClientEvent.mockRejectedValue(new Error('db down'));
    expect(await step('offered')).toEqual({ allowed: true, recorded: false });
  });

  it('no grant on a call the server cannot see (the sideband is down, or the call has ended)', async () => {
    registerVideoCall(SID);
    m.isConnected.mockReturnValue(false);
    expect(await step('offered')).toEqual({ allowed: false, recorded: false });
    m.isConnected.mockReturnValue(true);
    await step('offered');
    await step('accepted');
    m.isConnected.mockReturnValue(false);
    expect(await step('started')).toEqual({ allowed: false, recorded: false });
    expect(await step('stopped', 'server_refused')).toEqual({ allowed: true, recorded: true });
  });

  it('a forgotten call (a server restart) gets no grant', async () => {
    registerVideoCall(SID);
    forgetVideoCall(SID);
    expect(await step('offered')).toEqual({ allowed: false, recorded: false });
  });

  describe('what the model is told', () => {
    it('one quiet note when the camera comes on, one when it goes off after an ordinary stop', async () => {
      registerVideoCall(SID);
      await step('offered');
      await step('accepted');
      expect(m.appendThinking).not.toHaveBeenCalled();
      await step('started');
      await flush();
      expect(m.appendThinking.mock.calls).toEqual([[SID, VIDEO_MODEL_NOTE_ON]]);
      await step('stopped', 'exercise_end');
      await flush();
      expect(m.appendThinking.mock.calls).toEqual([
        [SID, VIDEO_MODEL_NOTE_ON],
        [SID, VIDEO_MODEL_NOTE_OFF],
      ]);
    });

    it.each(['safety', 'vendor_cut', 'handoff', 'call_end', 'reconnect'] as const)(
      'nothing is appended on a %s stop: the crisis pipeline or the close has the call',
      async (reason) => {
        registerVideoCall(SID);
        await step('offered');
        await step('accepted');
        await step('started');
        await flush();
        m.appendThinking.mockClear();
        await step('stopped', reason);
        await flush();
        expect(m.appendThinking).not.toHaveBeenCalled();
      },
    );

    it('a sideband that has gone, or that throws, changes nothing about a stop', async () => {
      registerVideoCall(SID);
      await step('offered');
      await step('accepted');
      await step('started');
      await flush();
      m.appendThinking.mockClear();
      m.isConnected.mockReturnValue(false);
      expect(await step('stopped', 'exercise_end')).toEqual({ allowed: true, recorded: true });
      await flush();
      expect(m.appendThinking).not.toHaveBeenCalled();

      m.isConnected.mockReturnValue(true);
      await step('offered');
      await step('accepted');
      await step('started');
      m.appendThinking.mockRejectedValue(new Error('socket closed'));
      expect(await step('stopped', 'exercise_end')).toEqual({ allowed: true, recorded: true });
      await flush();
    });
  });
});

describe('a clinical steer ends the grant (and never the other way round)', () => {
  const run = async (...events: Array<'offered' | 'accepted' | 'started'>) => {
    for (const event of events) await handleVideoGrantEvent({ session: SANDBOX, sessionId: SID, event });
  };

  it('a call without video: nothing happens, nothing is emitted', () => {
    noteClinicalSteer('live_other');
    expect(m.emit).not.toHaveBeenCalled();
  });

  it('a call with video and no grant: nothing to end, but no grant from here on', async () => {
    registerVideoCall(SID);
    noteClinicalSteer(SID);
    expect(m.emit).not.toHaveBeenCalled();
    await run('offered');
    expect(videoGrantPhase(SID)).toBe('none');
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it.each([['offered'], ['offered', 'accepted'], ['offered', 'accepted', 'started']] as const)(
    'during %j: the browser is told to release the camera now',
    async (...events) => {
      registerVideoCall(SID);
      await run(...events);
      noteClinicalSteer(SID);
      expect(m.emit).toHaveBeenCalledWith(VIDEO_GRANT_END_EVENT, { sessionId: SID, reason: 'safety' });
    },
  );

  it('the camera cannot be started after the steer, and the stop that follows sends the model nothing', async () => {
    registerVideoCall(SID);
    await run('offered', 'accepted');
    noteClinicalSteer(SID);
    expect(await handleVideoGrantEvent({ session: SANDBOX, sessionId: SID, event: 'started' })).toEqual({
      allowed: false,
      recorded: false,
    });

    _resetVideoPrototypeForTests();
    registerVideoCall(SID);
    await run('offered', 'accepted', 'started');
    await flush();
    m.appendThinking.mockClear();
    noteClinicalSteer(SID);
    // Even with an ordinary reason: the call is being steered.
    await handleVideoGrantEvent({ session: SANDBOX, sessionId: SID, event: 'stopped', reason: 'exercise_end' });
    await flush();
    expect(m.appendThinking).not.toHaveBeenCalled();
  });

  it('is synchronous and never throws, even with no socket server', () => {
    registerVideoCall(SID);
    delete (globalThis as unknown as { io?: unknown }).io;
    expect(noteClinicalSteer(SID)).toBeUndefined();
    (globalThis as unknown as { io: unknown }).io = {
      to: () => {
        throw new Error('boom');
      },
    };
    expect(() => noteClinicalSteer(SID)).not.toThrow();
  });
});
