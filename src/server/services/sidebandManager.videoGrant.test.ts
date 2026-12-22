// A clinical steer ends a camera grant, and never the other way round (video
// prototype: stage only, not part of the study). The sideband's one line for
// this runs AFTER the steer has been handed to the socket, also when that
// throws, and never for anything that is not a clinical steer. The REAL steer
// texts are used, so a steer that stops carrying the marker fails here.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  noteClinicalSteer: vi.fn(),
  noteSidebandDown: vi.fn(),
  poolQuery: vi.fn(),
  order: [] as string[],
}));
vi.mock('./videoPrototype.service.js', () => ({
  noteClinicalSteer: (sessionId: string) => {
    m.order.push(`grant-end:${sessionId}`);
    m.noteClinicalSteer(sessionId);
  },
  noteSidebandDown: (sessionId: string) => {
    m.order.push(`sideband-down:${sessionId}`);
    m.noteSidebandDown(sessionId);
  },
}));
vi.mock('../config/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => {
      m.order.push('db');
      return m.poolQuery(...args);
    },
  },
}));

import { sidebandManager, withKeepSpeaking } from './sidebandManager.service.js';
import {
  HARM_TO_OTHERS_GUIDANCE,
  RISK_CHECK_REQUIRED_GUIDANCE,
  SAFETY_PROTOCOL_GUIDANCE,
  steeringGuidance,
} from './crisisIntervention.service.js';
import { VIDEO_MODEL_NOTE_OFF, VIDEO_MODEL_NOTE_ON } from '../../shared/videoPrototype.js';

const SID = 'live_abc';
const manager = sidebandManager as unknown as {
  sendEvent: (sessionId: string, event: { type: string; content?: string }) => void;
  appendInstructions: (sessionId: string, content: string) => Promise<void>;
  appendThinking: (sessionId: string, content: string) => Promise<void>;
  isConnected: (sessionId: string) => boolean;
  handleClose: (sessionId: string, code: number, reason: Buffer) => Promise<void>;
};
const realIsConnected = manager.isConnected;

beforeEach(() => {
  m.noteClinicalSteer.mockReset();
  m.noteSidebandDown.mockReset();
  m.poolQuery.mockReset().mockResolvedValue({ rows: [] });
  m.order.length = 0;
  manager.isConnected = realIsConnected;
  manager.sendEvent = (_sessionId, event) => {
    m.order.push(`send:${event.type}`);
  };
});

describe('appendInstructions and the camera grant', () => {
  it.each([
    ['a medium steer', steeringGuidance(55, 'medium')],
    ['a high steer', steeringGuidance(85, 'high')],
    ['the risk check', RISK_CHECK_REQUIRED_GUIDANCE],
    ['the safety protocol', SAFETY_PROTOCOL_GUIDANCE],
    ['harm to others', HARM_TO_OTHERS_GUIDANCE],
  ])('%s: the steer is sent first, then the grant is ended', async (_name, steer) => {
    await manager.appendInstructions(SID, withKeepSpeaking(steer));
    expect(m.order).toEqual(['send:session.instructions.append', `grant-end:${SID}`]);
  });

  it('a steer the socket refuses still ends the grant, and the failure reaches the caller as before', async () => {
    manager.sendEvent = () => {
      m.order.push('send:threw');
      throw new Error('not connected');
    };
    await expect(manager.appendInstructions(SID, steeringGuidance(85, 'high'))).rejects.toThrow('not connected');
    expect(m.order).toEqual(['send:threw', `grant-end:${SID}`]);
  });

  it('an ordinary instruction (a tool outcome, a pacing nudge) ends nothing', async () => {
    await manager.appendInstructions(SID, "[The participant's grounding exercise just finished.]");
    expect(m.noteClinicalSteer).not.toHaveBeenCalled();
  });

  it('the camera notes are quiet context, not instructions, and are not clinical steers', async () => {
    await manager.appendThinking(SID, VIDEO_MODEL_NOTE_ON);
    await manager.appendThinking(SID, VIDEO_MODEL_NOTE_OFF);
    expect(m.order).toEqual(['send:session.thinking.append', 'send:session.thinking.append']);
    expect(m.noteClinicalSteer).not.toHaveBeenCalled();
  });
});

describe('a grant needs the sideband for its whole life', () => {
  it.each([
    ['a medium steer', steeringGuidance(55, 'medium')],
    ['a high steer', steeringGuidance(85, 'high')],
    ['the risk check', RISK_CHECK_REQUIRED_GUIDANCE],
    ['the safety protocol', SAFETY_PROTOCOL_GUIDANCE],
    ['harm to others', HARM_TO_OTHERS_GUIDANCE],
  ])('%s that cannot be injected (no sideband) still ends the grant', async (_name, steer) => {
    expect(sidebandManager.isConnected(SID)).toBe(false); // nothing attached in this test
    expect(await sidebandManager.tryInject(SID, 'system', steer, false)).toBe(false);
    expect(m.order).toEqual([`grant-end:${SID}`]); // nothing was sent
    expect(m.noteClinicalSteer).toHaveBeenCalledExactlyOnceWith(SID);
  });

  it('anything else that finds the sideband gone ends the grant as "nothing is watching"', async () => {
    expect(await sidebandManager.tryInject(SID, 'system', '[A pacing nudge.]', false)).toBe(false);
    expect(await sidebandManager.tryCommentary(SID, 'Something to say aloud.')).toBe(false);
    expect(m.noteSidebandDown.mock.calls).toEqual([[SID], [SID]]);
    expect(m.noteClinicalSteer).not.toHaveBeenCalled();
  });

  it('a steer that IS injected ends the grant once, through the send, and the sideband is not reported down', async () => {
    manager.isConnected = () => true;
    expect(await sidebandManager.tryInject(SID, 'system', steeringGuidance(85, 'high'), false)).toBe(true);
    expect(m.order).toEqual(['send:session.instructions.append', `grant-end:${SID}`]);
    expect(m.noteSidebandDown).not.toHaveBeenCalled();
  });

  it('an ordinary instruction over a connected sideband ends nothing', async () => {
    manager.isConnected = () => true;
    expect(await sidebandManager.tryInject(SID, 'system', '[A pacing nudge.]', false)).toBe(true);
    expect(m.noteClinicalSteer).not.toHaveBeenCalled();
    expect(m.noteSidebandDown).not.toHaveBeenCalled();
  });

  it.each([1000, 1006, 1011])(
    'the sideband socket closing (code %i) ends the grant first, before anything is awaited',
    async (code) => {
      const closing = manager.handleClose(SID, code, Buffer.from(''));
      // Synchronously, before the first await in the close handler.
      expect(m.order[0]).toBe(`sideband-down:${SID}`);
      await closing;
      expect(m.noteSidebandDown).toHaveBeenCalledExactlyOnceWith(SID);
      expect(m.order.indexOf('db')).toBeGreaterThan(0);
    },
  );
});
