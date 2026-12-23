// Whether the voice model is audibly speaking, and when a recovery session that
// has not spoken is asked again.

/**
 * Peak sample level (PCM16) above which a reflected output frame counts as the
 * assistant speaking rather than silence. The same threshold the red-team
 * harness uses on the received WebRTC track (liveVoiceClient isAudiblePcm).
 */
export const OPENING_AUDIBLE_PEAK = 500;

/** True when a base64 PCM16LE `session.output_audio.delta` frame carries speech-level energy. */
export function isAudibleOutputDelta(deltaBase64: unknown): boolean {
  if (typeof deltaBase64 !== 'string' || deltaBase64.length === 0) return false;
  let buf: Buffer;
  try {
    buf = Buffer.from(deltaBase64, 'base64');
  } catch {
    return false;
  }
  for (let i = 0; i + 1 < buf.length; i += 2) {
    if (Math.abs(buf.readInt16LE(i)) > OPENING_AUDIBLE_PEAK) return true;
  }
  return false;
}

/**
 * When the server re-sends the speak-first instruction to a recovery session
 * that has not spoken, in ms after `session.started`. A healthy recovery
 * session starts speaking 0.6 to 1.6 s after `session.started` (up to 3.2 s
 * for a browser still on the older instructions-append delivery; measured
 * 2026-11-18), so the first re-send waits out that range before acting.
 */
export const RECOVERY_SPEAK_RETRY_MS = [4_000, 8_000] as const;
