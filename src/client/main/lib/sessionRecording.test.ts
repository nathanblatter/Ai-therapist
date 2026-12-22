import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioUploader, UploaderStats } from './audioUploader';

type Push = (pcm: string, sampleRate: number) => void;

const { tees, uploaders, calls } = vi.hoisted(() => ({
  tees: [] as Array<{
    streams: unknown[];
    onMixed: (pcm: string, rate: number) => void;
    tap: { stream: unknown; onChunk: (pcm: string, rate: number) => void };
    stop: ReturnType<typeof vi.fn>;
  }>,
  uploaders: [] as Array<Record<string, unknown>>,
  calls: [] as string[],
}));

vi.mock('./audioTee', () => ({
  startMixedTee: (streams: unknown[], onMixed: Push, tap: { stream: unknown; onChunk: Push }) => {
    const stop = vi.fn(() => void calls.push('tee.stop'));
    tees.push({ streams, onMixed, tap, stop });
    return { stop };
  },
}));
vi.mock('./audioUploader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./audioUploader')>()),
  createAudioUploader: (sessionId: string, track: string) => {
    const uploader = {
      sessionId,
      track,
      push: vi.fn(),
      drain: vi.fn(async () => {
        calls.push(`${track}.drain`);
        return { track, chunksSent: 3 } as UploaderStats;
      }),
      beaconFinal: vi.fn((budget: number) => {
        calls.push(`${track}.beacon ${budget}`);
        return 100;
      }),
      micTimeline: () => ({ toggles: [[0, 1]], truncated: false, mutedMs: 0, totalMs: 9 }),
    };
    uploaders.push(uploader);
    return uploader as unknown as AudioUploader;
  },
}));

const { createSessionRecording } = await import('./sessionRecording');

const track = { enabled: true };
const mic = { getAudioTracks: () => [track] } as unknown as MediaStream;
const assistant = { name: 'assistant' } as unknown as MediaStream;

beforeEach(() => {
  tees.length = 0;
  uploaders.length = 0;
  calls.length = 0;
  track.enabled = true;
});

describe('createSessionRecording', () => {
  it('captures nothing until started', async () => {
    const report = vi.fn();
    const recording = createSessionRecording();
    recording.beaconTail(1000);
    await recording.stop(report);
    expect(tees).toEqual([]);
    expect(uploaders).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('mixes the mic with the assistant and uploads the mic alone as a second track', () => {
    createSessionRecording().start('s1', mic, assistant);
    expect(tees[0].streams).toEqual([mic, assistant]);
    expect(tees[0].tap.stream).toBe(mic);
    expect(uploaders.map((u) => [u.sessionId, u.track])).toEqual([
      ['s1', 'mixed'],
      ['s1', 'participant'],
    ]);
    tees[0].onMixed('both', 48000);
    tees[0].tap.onChunk('mic', 48000);
    expect(uploaders[0].push).toHaveBeenCalledExactlyOnceWith('both', 48000);
    expect(uploaders[1].push).toHaveBeenCalledExactlyOnceWith('mic', 48000, false);
  });

  it('marks each mic chunk with whether the mic was muted at that moment', () => {
    createSessionRecording().start('s1', mic, assistant);
    track.enabled = false;
    tees[0].tap.onChunk('quiet', 48000);
    track.enabled = true;
    tees[0].tap.onChunk('loud', 48000);
    expect(vi.mocked(uploaders[1].push as Push).mock.calls).toEqual([
      ['quiet', 48000, true],
      ['loud', 48000, false],
    ]);
  });

  it('ignores a second start while capturing', () => {
    const recording = createSessionRecording();
    recording.start('s1', mic, assistant);
    recording.start('s1', mic, assistant);
    expect(tees).toHaveLength(1);
    expect(uploaders).toHaveLength(2);
  });

  it('stops the capture, drains both tracks and reports once', async () => {
    const recording = createSessionRecording();
    recording.start('s1', mic, assistant);
    const report = vi.fn();
    await recording.stop(report);
    expect(calls).toEqual(['tee.stop', 'mixed.drain', 'participant.drain']);
    expect(report.mock.calls.map((c) => c[0])).toEqual(['audio_upload_summary', 'mic_timeline']);
    await recording.stop(report);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('can capture a recovery session while the cut one is still draining', async () => {
    const recording = createSessionRecording();
    recording.start('cut', mic, assistant);
    let finish!: () => void;
    vi.mocked(uploaders[0].drain as AudioUploader['drain']).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({} as UploaderStats);
      }),
    );
    const draining = recording.stop(vi.fn());
    recording.start('recovery', mic, assistant);
    expect(uploaders.map((u) => u.sessionId)).toEqual(['cut', 'cut', 'recovery', 'recovery']);
    finish();
    await draining;
    expect(tees[1].stop).not.toHaveBeenCalled();
  });

  it('never rejects, so a failed drain cannot stop POST /end', async () => {
    const recording = createSessionRecording();
    recording.start('s1', mic, assistant);
    vi.mocked(uploaders[0].drain as AudioUploader['drain']).mockRejectedValue(new Error('gone'));
    await expect(recording.stop(vi.fn())).resolves.toBeUndefined();
  });

  it('on page hide stops the capture first, then beacons the participant track before the mix', () => {
    const recording = createSessionRecording();
    recording.start('s1', mic, assistant);
    recording.beaconTail(1000);
    expect(calls).toEqual(['tee.stop', 'participant.beacon 1000', 'mixed.beacon 900']);
  });
});
