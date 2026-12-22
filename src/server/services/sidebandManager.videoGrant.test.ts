// A clinical steer ends a camera grant, and never the other way round (video
// prototype: stage only, not part of the study). The sideband's one line for
// this runs AFTER the steer has been handed to the socket, also when that
// throws, and never for anything that is not a clinical steer. The REAL steer
// texts are used, so a steer that stops carrying the marker fails here.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ noteClinicalSteer: vi.fn(), order: [] as string[] }));
vi.mock('./videoPrototype.service.js', () => ({
  noteClinicalSteer: (sessionId: string) => {
    m.order.push(`grant-end:${sessionId}`);
    m.noteClinicalSteer(sessionId);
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
};

beforeEach(() => {
  m.noteClinicalSteer.mockReset();
  m.order.length = 0;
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
