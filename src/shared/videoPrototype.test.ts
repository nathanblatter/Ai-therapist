// The video prototype's shared vocabulary (stage only, not part of the
// study): what counts as "the server said open", what counts as an offer or
// an answer with video, and the wording, which is NOT study wording.
import { describe, it, expect } from 'vitest';
import {
  VIDEO_CAPABLE_MODELS,
  VIDEO_GRANT_EVENT_KINDS,
  VIDEO_GRANT_QUIET_NOTE_REASONS,
  VIDEO_GRANT_REASONS,
  VIDEO_MODEL_NOTE_OFF,
  VIDEO_MODEL_NOTE_ON,
  isVideoGrantEvent,
  isVideoGrantReason,
  readVideoPrototypeHint,
  VIDEO_GRANT_LEASE_MS,
  VIDEO_GRANT_LEASE_RENEW_MS,
  VIDEO_NOT_PERMITTED_ERROR,
  VIDEO_START_NO_VENDOR_SESSION_KEY,
  sdpAnswerAcceptsVideo,
  sdpOffersVideo,
  videoStartMayRetryAudioOnly,
} from './videoPrototype';
import { VIDEO_PROTOTYPE_WORDING, listParticipantWording, listVideoPrototypeWording } from './participantWording';

const AUDIO_SDP = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=sendrecv', ''].join(
  '\r\n',
);
const video = (port: number, direction: string) =>
  AUDIO_SDP + ['m=video ' + port + ' UDP/TLS/RTP/SAVPF 102', 'a=rtpmap:102 H264/90000', direction, ''].join('\r\n');

describe('the hint in the participant-experience answer', () => {
  it('is yes only for a literal true under the key', () => {
    expect(readVideoPrototypeHint({ videoInputPrototype: true })).toBe(true);
    for (const body of [
      null,
      undefined,
      'true',
      [],
      {},
      { videoInputPrototype: 'true' },
      { videoInputPrototype: 1 },
      { videoInputPrototype: false },
      { video_input_prototype: true },
      { openingContract: true, perceptionIndicator: true, honestEndings: true },
    ]) {
      expect(readVideoPrototypeHint(body), JSON.stringify(body)).toBe(false);
    }
  });
});

describe('SDP', () => {
  it('an audio-only offer does not ask for video; one with a video section does', () => {
    expect(sdpOffersVideo(AUDIO_SDP)).toBe(false);
    expect(sdpOffersVideo('v=0 offer')).toBe(false);
    expect(sdpOffersVideo(undefined)).toBe(false);
    expect(sdpOffersVideo(video(9, 'a=sendonly'))).toBe(true);
    // The word alone, or an attribute that mentions it, is not a media section.
    expect(sdpOffersVideo(AUDIO_SDP + 'a=msid:video x\r\n')).toBe(false);
  });

  it('the offer test is tolerant: letter case, spacing, a byte order mark and odd line starts all count as video', () => {
    const line = (m: string) => AUDIO_SDP + m + ' 9 UDP/TLS/RTP/SAVPF 102\r\na=sendonly\r\n';
    for (const m of [
      'm=video',
      'M=video',
      'm=VIDEO',
      'M=Video',
      ' m=video',
      '\tm=video',
      'm =video',
      'm= video',
      '\uFEFFm=video',
      '\u200Bm=video',
      'm=\u200Bvideo',
      'm\u0000=video',
      'x m=video', // not at the start of a line
    ]) {
      expect(sdpOffersVideo(line(m)), JSON.stringify(m)).toBe(true);
    }
    // The whole offer behind a byte order mark, or with bare CR or LF line ends.
    expect(sdpOffersVideo('\uFEFF' + video(9, 'a=sendonly'))).toBe(true);
    expect(sdpOffersVideo(video(9, 'a=sendonly').replace(/\r\n/g, '\r'))).toBe(true);
    expect(sdpOffersVideo(video(9, 'a=sendonly').replace(/\r\n/g, '\n'))).toBe(true);
    // A video line first, before any audio.
    expect(sdpOffersVideo('m=video 9 UDP/TLS/RTP/SAVPF 102\r\n' + AUDIO_SDP)).toBe(true);
    // And the ordinary audio offer, also behind a byte order mark, is still not video.
    expect(sdpOffersVideo('\uFEFF' + AUDIO_SDP)).toBe(false);
    expect(sdpOffersVideo(AUDIO_SDP.toUpperCase())).toBe(false);
  });

  it('the answer accepts video only as a live, receive-only section', () => {
    expect(sdpAnswerAcceptsVideo(video(9, 'a=recvonly'))).toBe(true);
    expect(sdpAnswerAcceptsVideo(AUDIO_SDP)).toBe(false);
    expect(sdpAnswerAcceptsVideo(video(0, 'a=recvonly'))).toBe(false); // rejected section
    expect(sdpAnswerAcceptsVideo(video(9, 'a=inactive'))).toBe(false);
    expect(sdpAnswerAcceptsVideo(video(9, 'a=sendonly'))).toBe(false);
    expect(sdpAnswerAcceptsVideo(video(9, 'a=sendrecv'))).toBe(false);
    expect(sdpAnswerAcceptsVideo(video(9, 'a=recvonly') + 'm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=recvonly\r\n')).toBe(
      false,
    );
    expect(sdpAnswerAcceptsVideo('answer')).toBe(false);
    expect(sdpAnswerAcceptsVideo(null)).toBe(false);
  });
});

describe('starting again without video', () => {
  it('only when the server said no vendor session was created', () => {
    expect(videoStartMayRetryAudioOnly(409, { error: VIDEO_NOT_PERMITTED_ERROR })).toBe(true);
    expect(videoStartMayRetryAudioOnly(500, { error: 'x', [VIDEO_START_NO_VENDOR_SESSION_KEY]: true })).toBe(true);
  });
  it('never for any other failure: a 500 after the vendor took the call, a timeout, a gate, an unreadable body', () => {
    for (const [status, body] of [
      [500, { error: 'Failed to create Live session' }],
      [500, null],
      [500, { [VIDEO_START_NO_VENDOR_SESSION_KEY]: 'true' }],
      [503, { error: 'provider_unavailable' }],
      [503, { error: 'monitoring_unavailable' }],
      [409, { error: 'live_not_active' }],
      [409, null],
      [403, { error: VIDEO_NOT_PERMITTED_ERROR }],
      [429, {}],
      [502, 'Bad gateway'],
      [0, undefined],
    ] as const) {
      expect(videoStartMayRetryAudioOnly(status, body), JSON.stringify([status, body])).toBe(false);
    }
  });
});

describe('the lease', () => {
  it('ten seconds at most, renewed at least three times within it', () => {
    expect(VIDEO_GRANT_LEASE_MS).toBeLessThanOrEqual(10_000);
    expect(VIDEO_GRANT_LEASE_MS / VIDEO_GRANT_LEASE_RENEW_MS).toBeGreaterThanOrEqual(3);
  });
});

describe('the record', () => {
  it('five events, a fixed list of reasons, and nothing else passes', () => {
    expect(VIDEO_GRANT_EVENT_KINDS).toEqual([
      'video_grant_offered',
      'video_grant_accepted',
      'video_grant_declined',
      'video_grant_started',
      'video_grant_stopped',
    ]);
    expect(isVideoGrantEvent('started')).toBe(true);
    expect(isVideoGrantEvent('frame')).toBe(false);
    expect(isVideoGrantEvent(undefined)).toBe(false);
    for (const reason of VIDEO_GRANT_REASONS) expect(isVideoGrantReason(reason)).toBe(true);
    expect(isVideoGrantReason('the participant looked tired')).toBe(false);
    expect(isVideoGrantReason({ reason: 'safety' })).toBe(false);
  });

  it('the model is told the camera is off only after an ordinary stop, never during a safety stop or a close', () => {
    for (const reason of ['safety', 'vendor_cut', 'handoff', 'call_end', 'reconnect', 'server_refused'] as const) {
      expect(VIDEO_GRANT_QUIET_NOTE_REASONS).not.toContain(reason);
    }
    expect(VIDEO_GRANT_QUIET_NOTE_REASONS).toContain('exercise_end');
    expect(VIDEO_GRANT_QUIET_NOTE_REASONS).toContain('participant_stopped');
  });

  it('only the model documented to take video is listed', () => {
    expect(VIDEO_CAPABLE_MODELS).toEqual(['gpt-live-1.2']);
  });
});

describe('what the model is told (prototype only)', () => {
  it('never asks the model to describe, assess or remember what it sees', () => {
    for (const note of [VIDEO_MODEL_NOTE_ON, VIDEO_MODEL_NOTE_OFF]) {
      expect(note).not.toMatch(
        /\b(describe|assess|evaluate|observe|notice|look for|watch for|mood|affect|expression)\b/i,
      );
      expect(note).toMatch(/^\[.*\]$/s);
      expect(note.length).toBeLessThan(400);
    }
    expect(VIDEO_MODEL_NOTE_ON).toMatch(/Do not comment on their appearance/);
    expect(VIDEO_MODEL_NOTE_ON).toMatch(/Do not store or repeat/);
    expect(VIDEO_MODEL_NOTE_OFF).toMatch(/no live view/);
  });
});

describe('wording: video prototype (stage only, not study wording)', () => {
  const group = listVideoPrototypeWording();

  it('is its own labelled group and is not in the study list', () => {
    expect(group.group).toBe('Video prototype (stage only, not study wording)');
    expect(group.strings).toEqual(Object.values(VIDEO_PROTOTYPE_WORDING));
    const study = new Set(listParticipantWording().flatMap((g) => g.strings));
    for (const s of group.strings) expect(study.has(s), s).toBe(false);
    expect(listParticipantWording().map((g) => g.group.slice(0, 2))).toEqual(['P1', 'P2', 'P3']);
  });

  it('says what the assistant sees, that the app stores nothing, that no is fine and stopping is always possible', () => {
    expect(VIDEO_PROTOTYPE_WORDING.askSees).toMatch(/sees whatever your camera sees/);
    expect(VIDEO_PROTOTYPE_WORDING.askNotStored).toMatch(/does not record or save any picture or video/);
    // Honest about where the picture goes: not "nothing leaves your device".
    expect(VIDEO_PROTOTYPE_WORDING.askNotStored).toMatch(/goes to the AI service/);
    expect(VIDEO_PROTOTYPE_WORDING.askChoice).toMatch(/You can say no/);
    expect(VIDEO_PROTOTYPE_WORDING.askChoice).toMatch(/turn the camera off at any time/);
    expect(VIDEO_PROTOTYPE_WORDING.askChoice).toMatch(/works the same without it/);
  });

  it('promises nothing the code does not do, and has no emoji', () => {
    for (const s of group.strings) {
      expect(s.trim()).toBe(s);
      expect(s.length).toBeGreaterThan(0);
      expect(/\p{Extended_Pictographic}/u.test(s), s).toBe(false);
      expect(s).not.toMatch(/private|secret|anonymous|never leaves|deleted|encrypted/i);
    }
  });
});
