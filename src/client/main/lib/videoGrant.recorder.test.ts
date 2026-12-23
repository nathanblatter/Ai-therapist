// Nothing from the camera is stored (video prototype: stage only, not part of
// the study). Video as research data is ruled out, so this file fails if a
// video track could reach the recording pipeline.
//
// The recording path, end to end (docs/recordings.md):
//   browser  App.tsx -> startMixedTee([mic stream, assistant stream]) -> PCM16
//            chunks -> createAudioUploader -> POST /api/sessions/:id/audio
//   server   recorder.service -> WAV in the recordings bucket
// The tee is the only way in. Three things are pinned:
//   1. the tee itself never builds a recorder node from a video track, even
//      when it is handed a stream that carries one;
//   2. the camera code never touches the tee, the uploader, the microphone
//      stream, a MediaRecorder, a canvas or a <video> element;
//   3. the only thing the camera code sends anywhere is an event name and a
//      reason.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioOnlyStream, startAudioTee, startMixedTee } from './audioTee';

const here = dirname(fileURLToPath(import.meta.url));
const mainDir = join(here, '..');
const clientDir = join(mainDir, '..');
const read = (path: string) => readFileSync(path, 'utf8');
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

interface FakeMediaTrack {
  kind: 'audio' | 'video';
}
class FakeStream {
  constructor(public tracks: FakeMediaTrack[]) {}
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  getTracks() {
    return [...this.tracks];
  }
}
const asStream = (s: FakeStream) => s as unknown as MediaStream;

/** A Web Audio context that remembers every stream a recorder node was built from. */
function fakeAudio() {
  const recorded: FakeStream[] = [];
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, onaudioprocess: null });
  class FakeAudioContext {
    state = 'running';
    sampleRate = 48000;
    destination = {};
    createMediaStreamSource(stream: MediaStream) {
      recorded.push(stream as unknown as FakeStream);
      return node();
    }
    createScriptProcessor() {
      return node();
    }
    createGain() {
      return node();
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  }
  vi.stubGlobal('window', {
    AudioContext: FakeAudioContext,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('MediaStream', FakeStream);
  return recorded;
}

afterEach(() => vi.unstubAllGlobals());

describe('the recorder never takes a video track', () => {
  const mic = () => new FakeStream([{ kind: 'audio' }]);
  const micWithCamera = () => new FakeStream([{ kind: 'audio' }, { kind: 'video' }]);
  const assistant = () => new FakeStream([{ kind: 'audio' }]);

  it('audio-only streams pass through untouched (the recording is what it was)', () => {
    const stream = mic();
    expect(audioOnlyStream(asStream(stream))).toBe(stream);
  });

  it('a stream that carries a video track is replaced by its audio tracks alone, loudly', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const made = audioOnlyStream(
      asStream(micWithCamera()),
      (tracks) => new FakeStream(tracks as unknown as FakeMediaTrack[]) as unknown as MediaStream,
    ) as unknown as FakeStream;
    expect(made.getVideoTracks()).toEqual([]);
    expect(made.getAudioTracks()).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/video track was handed to the recorder/));
    error.mockRestore();
  });

  it('the mixed tee: no recorder node is ever built from a stream with a video track', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recorded = fakeAudio();
    const handle = startMixedTee([asStream(micWithCamera()), asStream(assistant())], () => {}, {
      stream: asStream(micWithCamera()),
      onChunk: () => {},
    });
    expect(recorded).toHaveLength(3); // mic, assistant, participant tap
    for (const stream of recorded) expect(stream.getVideoTracks()).toEqual([]);
    handle.stop();
    error.mockRestore();
  });

  it('the single-stream tee: the same', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recorded = fakeAudio();
    startAudioTee(asStream(micWithCamera()), () => {}).stop();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].getVideoTracks()).toEqual([]);
    error.mockRestore();
  });

  it('a stream of video alone gives the mixed tee nothing to record', () => {
    const recorded = fakeAudio();
    startMixedTee([asStream(new FakeStream([{ kind: 'video' }]))], () => {}).stop();
    expect(recorded).toEqual([]);
  });

  it('every createMediaStreamSource in the tee goes through audioOnlyStream', () => {
    const tee = stripComments(read(join(here, 'audioTee.ts')));
    const calls = tee.match(/createMediaStreamSource\([^)]*\)?\)/g) ?? [];
    expect(calls.length).toBe(3);
    for (const call of calls) expect(call).toMatch(/^createMediaStreamSource\(audioOnlyStream\(/);
  });
});

describe('the camera code cannot reach a recorder, an upload or storage', () => {
  const grant = stripComments(read(join(here, 'videoGrant.ts')));
  const panel = stripComments(read(join(mainDir, 'components', 'VideoGrantPanel.tsx')));
  const app = stripComments(read(join(mainDir, 'components', 'App.tsx')));

  it('videoGrant.ts imports only its vocabulary and the perception types', () => {
    const imports = [...grant.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(['../../../shared/videoPrototype', './perception']);
  });

  it('neither camera file names a recorder, an uploader, a canvas, a video element or storage', () => {
    for (const [name, text] of [
      ['videoGrant.ts', grant],
      ['VideoGrantPanel.tsx', panel],
    ] as const) {
      expect(text, name).not.toMatch(
        /MediaRecorder|audioTee|audioUploader|createAudioUploader|startMixedTee|sessionRecording|createSessionRecording|captureStream|ImageCapture|grabFrame|takePhoto|toDataURL|toBlob|drawImage|<canvas|<video|createElement\(|srcObject|localStorage|sessionStorage|indexedDB|sendBeacon|reportClientEvent|logConversation|console\.(log|info|debug)/,
      );
    }
  });

  it('the one network call in the camera code is the grant route, and its body is an event and a reason', () => {
    const fetches = grant.match(/fetchImpl\(/g) ?? [];
    expect(fetches.length).toBe(1);
    expect(grant).not.toMatch(/\bfetch\(/);
    expect(grant).toMatch(/fetchImpl\(`\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/video-grant`/);
    expect(grant).toMatch(/body: JSON\.stringify\(reason \? \{ event, reason \} : \{ event \}\)/);
    expect(panel).not.toMatch(/fetch|XMLHttpRequest|WebSocket/);
  });

  it('nowhere in the client is there a MediaRecorder, a frame grab or a camera preview element', () => {
    for (const file of sources(clientDir)) {
      const text = stripComments(read(file));
      expect(text, file).not.toMatch(/\bMediaRecorder\b|\bImageCapture\b|captureStream\(|getDisplayMedia\(/);
      expect(text, file).not.toMatch(/<video\b|createElement\(\s*['"]video['"]\s*\)/);
    }
  });

  it('App.tsx gives the recorder and the microphone state only the microphone and assistant streams', () => {
    // The recording is started from `ms` (the getUserMedia audio stream) and
    // the remote stream, in both voice backends, and from nothing else.
    const starts = (app.match(/\brecording\.start\([^)]*\)/g) ?? []).map((t) => t.replace(/\s+/g, ''));
    expect(starts.sort()).toEqual([
      'recording.start(newSessionId,ms,assistant)',
      'recording.start(newSessionId,ms,client.remoteStream)',
    ]);
    // Under that one name only: no alias, no second recording, no tee or
    // uploader of App's own.
    expect(app.match(/createSessionRecording\(/g)?.length).toBe(1);
    expect(app.match(/\brecordingRef\b/g)?.length).toBe(4);
    expect(app).not.toMatch(/startMixedTee|startAudioTee|createAudioUploader/);

    // sessionRecording.ts hands those two streams to the tee as they came, and
    // the participant-only tap is the same microphone stream.
    const recording = stripComments(read(join(here, 'sessionRecording.ts')));
    expect(recording.match(/startMixedTee\(/g)?.length).toBe(1);
    expect(recording).toMatch(/start: \(sessionId, mic, assistant\) =>/);
    expect(recording).toMatch(/startMixedTee\(\[mic, assistant\],/);
    expect(recording.match(/stream: [^,]+,/g)).toEqual(['stream: mic,']);
    // Nothing else in the client starts a tee.
    for (const file of sources(clientDir)) {
      if (/(audioTee|sessionRecording)\.ts$/.test(file)) continue;
      expect(stripComments(read(file)), file).not.toMatch(/startMixedTee\(|startAudioTee\(/);
    }

    // For GPT-Live those are the call's own microphone and remote stream.
    const call = stripComments(read(join(here, 'liveCall.ts')));
    expect(app).toMatch(/const ms = await call\.openMicrophone\(\);/);
    expect(app).toMatch(/call\.onAssistantAudio\(\(track, assistant\) => \{/);
    expect(call).toMatch(/pc\.ontrack = \(e\) => on\(e\.track, e\.streams\[0\]\);/);

    // The microphone stream is built from an audio-only request.
    expect(app).not.toMatch(/getUserMedia/);
    expect(call.match(/getUserMedia\(/g)?.length).toBe(1);
    for (const request of call.match(/getUserMedia\(\s*\{[\s\S]{0,300}?\}\s*\)/g) ?? []) {
      expect(request).not.toMatch(/\bvideo\s*:/);
    }
    // The camera track is never added to a stream or to the connection as a
    // track of its own: it only ever sits on the video transceiver's sender.
    expect(app).not.toMatch(/\.addTrack\(/);
    expect(call.match(/\.addTrack\(/g)?.length).toBe(1);
    expect(call).toMatch(/pc\.addTrack\(mic\.getTracks\(\)\[0\], mic\);/);
    expect(app).not.toMatch(/setLocalStream\([^)]*(video|camera|grant)/i);
  });
});
