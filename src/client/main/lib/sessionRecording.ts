// The browser's side of a session's audio recording, shared by both voice
// backends: tap the microphone and the assistant's stream (audioTee.ts), and
// upload two tracks over plain HTTP (audioUploader.ts) for the whole session,
// so the server can record it and relay it live to any admin who is listening.
//
//   mixed        mic + assistant, one PCM stream
//   participant  the mic alone, taken before the mix gain, for prosody
//                research: a subset of the audio already in the mix, under the
//                same consent
//
// The caller owns the consent gate: nothing here runs unless App.tsx calls
// start(), which it does only with features.session_recording_enabled on (also
// shown in the consent screen the participant just accepted).
import { startMixedTee, type AudioTeeHandle } from './audioTee';
import {
  beaconRecordingTail,
  createAudioUploader,
  drainAndReport,
  isMicMuted,
  type AudioUploader,
  type ReportFn,
} from './audioUploader';

export interface SessionRecording {
  /** Start capturing. Does nothing while a capture is already running. */
  start: (sessionId: string, mic: MediaStream, assistant: MediaStream) => void;
  /**
   * Stop capturing the session's audio and drain both uploaders (bounded by
   * DRAIN_TIMEOUT_MS), then report the upload counts and the mic timeline once
   * (ai-therapist-372). The tee and the uploaders are released synchronously,
   * so a recovery session can start its own capture at once; only the drain is
   * asynchronous. Callers await it before POST /end, except on the
   * content-filter takeover, where it runs in the background so it can never
   * delay the hold screen and the crisis numbers. Never rejects.
   */
  stop: (report: ReportFn) => Promise<void>;
  /**
   * The page is going away: stop capturing and beacon the unsent tail inside
   * `budgetBytes`, participant track first. The rest is lost, and counted.
   */
  beaconTail: (budgetBytes: number) => void;
}

/** One per page; it holds at most one running capture. */
export function createSessionRecording(): SessionRecording {
  let tee: AudioTeeHandle | null = null;
  let mixed: AudioUploader | null = null;
  let participant: AudioUploader | null = null;

  const stopTee = () => {
    tee?.stop();
    tee = null;
  };

  return {
    start: (sessionId, mic, assistant) => {
      if (tee) return;
      const mixedUploader = createAudioUploader(sessionId, 'mixed');
      mixed = mixedUploader;
      const participantUploader = createAudioUploader(sessionId, 'participant');
      participant = participantUploader;
      tee = startMixedTee([mic, assistant], (pcm, sampleRate) => mixedUploader.push(pcm, sampleRate), {
        stream: mic,
        // Each chunk carries whether the mic was muted (the mic button
        // disables this very track), so muted stretches are not mistaken for
        // lost audio and prosody analysis can tell them from pauses.
        onChunk: (pcm, sampleRate) => participantUploader.push(pcm, sampleRate, isMicMuted(mic)),
      });
    },
    stop: (report) => {
      stopTee();
      const uploaders = { mixed, participant };
      mixed = null;
      participant = null;
      if (!uploaders.mixed && !uploaders.participant) return Promise.resolve();
      return drainAndReport(uploaders, report).catch(() => {});
    },
    beaconTail: (budgetBytes) => {
      if (!mixed && !participant) return;
      stopTee();
      beaconRecordingTail({ mixed, participant }, budgetBytes);
    },
  };
}
