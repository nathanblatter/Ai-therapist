// The perception indicator (harness PRD P2): a small, constant line in a
// session that says what the assistant can perceive right now. Behind the
// `perception_indicator` switch; with it off nothing here is mounted.
//
// The state comes from the real microphone track and the real connection
// (lib/perception.ts), never from the mic button's own state. Not colour
// only: every state has its own icon and its own words. Changes are announced
// politely to a screen reader; the indicator never takes focus.
//
// The camera half renders only when a camera state is passed. Only the
// stage-only video prototype passes one (lib/videoGrant.ts, behind three
// server-side locks); this file opens no media of any kind.
import { useEffect, useRef, useState } from 'react';
import { HelpCircle, Mic, MicOff, Video, VideoOff } from 'react-feather';
import { PERCEPTION_LABELS, PERCEPTION_REGION_LABEL } from '../../../shared/participantWording';
import {
  cameraLabelKey,
  createPerceptionTracker,
  micLabelKey,
  type CameraPerception,
  type MicPerception,
  type MicPermission,
  type PerceptionConnection,
  type PerceptionSnapshot,
  type PerceptionTrack,
} from '../lib/perception';

/** How often the real track and connection are read again. `enabled` has no
 *  change event, so this is what catches the mic button. */
export const PERCEPTION_POLL_MS = 400;

type Tone = 'on' | 'quiet' | 'unsure';

const TONE_CLASS: Record<Tone, string> = {
  on: 'bg-emerald-50 border-emerald-200 text-emerald-900',
  quiet: 'bg-gray-100 border-gray-200 text-gray-700',
  unsure: 'bg-amber-50 border-amber-200 text-amber-900',
};

function micTone(mic: MicPerception): Tone {
  if (mic === 'listening') return 'on';
  if (mic === 'reconnecting' || mic === 'unknown') return 'unsure';
  return 'quiet';
}

function MicIcon({ mic }: { mic: MicPerception }) {
  if (mic === 'listening') return <Mic size={14} aria-hidden="true" />;
  if (mic === 'reconnecting' || mic === 'unknown') return <HelpCircle size={14} aria-hidden="true" />;
  return <MicOff size={14} aria-hidden="true" />;
}

function CameraIcon({ camera }: { camera: CameraPerception }) {
  if (camera === 'on') return <Video size={14} aria-hidden="true" />;
  if (camera === 'off') return <VideoOff size={14} aria-hidden="true" />;
  return <HelpCircle size={14} aria-hidden="true" />;
}

function Pill({
  tone,
  state,
  label,
  children,
}: {
  tone: Tone;
  state: string;
  label: { short: string; full: string };
  children: React.ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${TONE_CLASS[tone]}`}
      data-state={state}
      title={label.full}
    >
      {children}
      {/* The short words are what sighted participants read; the full
          sentence is what a screen reader announces. */}
      <span aria-hidden="true">{label.short}</span>
      <span className="sr-only">{label.full}</span>
    </span>
  );
}

/** Presentation only. Renders nothing without a snapshot. */
export default function PerceptionIndicator({ snapshot }: { snapshot: PerceptionSnapshot | null }) {
  if (!snapshot) return null;
  const micLabel = PERCEPTION_LABELS[micLabelKey(snapshot.mic)];
  return (
    <div
      className="w-full flex flex-wrap items-center justify-center gap-2 px-3 pt-2"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label={PERCEPTION_REGION_LABEL}
      data-testid="perception-indicator"
    >
      <Pill tone={micTone(snapshot.mic)} state={`mic-${snapshot.mic}`} label={micLabel}>
        <MicIcon mic={snapshot.mic} />
      </Pill>
      {snapshot.camera !== null && (
        <Pill
          tone={snapshot.camera === 'on' ? 'on' : snapshot.camera === 'off' ? 'quiet' : 'unsure'}
          state={`camera-${snapshot.camera}`}
          label={PERCEPTION_LABELS[cameraLabelKey(snapshot.camera)]}
        >
          <CameraIcon camera={snapshot.camera} />
        </Pill>
      )}
    </div>
  );
}

export interface UsePerceptionOptions {
  /** The `perception_indicator` switch. Off: no timer, no listeners, null. */
  enabled: boolean;
  /** 'voice' or 'text' while a session is on screen; null when none is. */
  mode: 'voice' | 'text' | null;
  /** The session's local (microphone) stream, as the call uses it. */
  localStream: MediaStream | null;
  /** Reads the call's connection from the transport, each time it is asked. */
  getConnection: () => PerceptionConnection;
  /**
   * Video input prototype only (stage, not part of the study): the camera
   * track of the current call's grant, or null when the call can carry video
   * and no camera is open. Leave undefined everywhere else: no camera state
   * exists and nothing is rendered for one.
   */
  cameraTrack?: PerceptionTrack | null;
}

/**
 * Follows the real microphone track and connection while a session is on
 * screen and returns the state to show. Returns null (and does nothing at
 * all) while the switch is off.
 *
 * One tracker lives for as long as the switch is on, across sessions: it has
 * to remember a call's microphone track after the app has moved on to typed
 * chat, to be able to say whether that capture has really been released.
 */
export function usePerception({
  enabled,
  mode,
  localStream,
  getConnection,
  cameraTrack,
}: UsePerceptionOptions): PerceptionSnapshot | null {
  const [snapshot, setSnapshot] = useState<PerceptionSnapshot | null>(null);
  const latest = useRef({ mode, localStream, getConnection, cameraTrack });
  latest.current = { mode, localStream, getConnection, cameraTrack };
  const readRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    const tracker = createPerceptionTracker(setSnapshot);
    let permission: MicPermission = 'unknown';
    let permissionStatus: PermissionStatus | null = null;
    let cancelled = false;

    const read = () => {
      const now = latest.current;
      const track = (now.localStream?.getAudioTracks()[0] ?? null) as PerceptionTrack | null;
      tracker.update({
        mode: now.mode,
        micTrack: track,
        connection: now.getConnection(),
        permission,
        ...(now.cameraTrack !== undefined ? { cameraTrack: now.cameraTrack } : {}),
      });
    };
    readRef.current = read;
    read();

    // The tab coming back: timers are throttled in a background tab.
    const onRegain = () => {
      if (document.visibilityState !== 'hidden') read();
    };
    document.addEventListener('visibilitychange', onRegain);
    window.addEventListener('focus', onRegain);
    window.addEventListener('pageshow', onRegain);
    window.addEventListener('online', onRegain);
    // A microphone plugged in or pulled out.
    navigator.mediaDevices?.addEventListener?.('devicechange', read);
    // The browser's microphone permission being changed mid-session.
    function onPermission() {
      if (permissionStatus) permission = permissionStatus.state;
      read();
    }
    navigator.permissions
      ?.query?.({ name: 'microphone' as PermissionName })
      .then((status) => {
        if (cancelled) return;
        permissionStatus = status;
        permission = status.state;
        status.addEventListener('change', onPermission);
        read();
      })
      .catch(() => {
        /* not supported here: permission stays unknown */
      });

    return () => {
      cancelled = true;
      readRef.current = null;
      document.removeEventListener('visibilitychange', onRegain);
      window.removeEventListener('focus', onRegain);
      window.removeEventListener('pageshow', onRegain);
      window.removeEventListener('online', onRegain);
      navigator.mediaDevices?.removeEventListener?.('devicechange', read);
      permissionStatus?.removeEventListener('change', onPermission);
      tracker.dispose();
    };
  }, [enabled]);

  // A new session, a new stream, a hand-off: read at once, and keep reading
  // while a session is on screen. `enabled` (the mic button, the wrap-up
  // lock) and the connection state have no event this can rely on across
  // both voice backends, so the timer is what catches them.
  useEffect(() => {
    if (!enabled) return;
    readRef.current?.();
    if (mode === null) return;
    const timer = setInterval(() => readRef.current?.(), PERCEPTION_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, mode, localStream, cameraTrack]);

  return enabled ? snapshot : null;
}
