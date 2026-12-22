// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY
// (shared/videoPrototype.ts). The participant's side of a camera grant:
//
//   - the question, asked in the app BEFORE the browser's own permission
//     prompt, with "no" as the default (it has the focus, and Escape and the
//     backdrop both mean no);
//   - while the camera is on: a line that says so and a "Turn camera off"
//     button that is always there. The line is worded from the camera state
//     the perception indicator derived from the real track (lib/perception.ts),
//     not from what this component believes;
//   - a one-line notice after the camera went off or could not be turned on.
//
// It sits above the exercise overlay (which covers the page, the perception
// indicator included), so the camera's state is visible for as long as the
// exercise is. It never sits above anything else: while a crisis or resource
// card, a safety plan, a recovery, ending or hand-off screen or any other
// tool overlay is up (`yielding`, decided by videoGrantYieldsTo), this
// component draws nothing at all, and the app releases the grant.
//
// Presentation only: no media, no network. Renders nothing while there is
// nothing to say, which is always the case outside the prototype.
import { useEffect, useRef } from 'react';
import { Video, VideoOff, X } from 'react-feather';
import { PERCEPTION_LABELS, VIDEO_PROTOTYPE_WORDING as W } from '../../../shared/participantWording';
import { cameraLabelKey, type CameraPerception } from '../lib/perception';
import type { VideoGrantSnapshot } from '../lib/videoGrant';

export interface VideoGrantPanelProps {
  grant: VideoGrantSnapshot | null;
  /** The camera state read from the real track; null when it is not known here. */
  camera: CameraPerception | null;
  /** Another screen takes precedence (lib/videoGrant.ts videoGrantYieldsTo): draw nothing. */
  yielding: boolean;
  onAccept: () => void;
  onDecline: () => void;
  onTurnOff: () => void;
  onDismissNotice: () => void;
}

export default function VideoGrantPanel({
  grant,
  camera,
  yielding,
  onAccept,
  onDecline,
  onTurnOff,
  onDismissNotice,
}: VideoGrantPanelProps) {
  const noRef = useRef<HTMLButtonElement>(null);
  const asking = !yielding && grant?.attached === true && grant.state === 'asking';

  const declineRef = useRef(onDecline);
  declineRef.current = onDecline;

  // Once per question: "no" takes the focus, and Escape means no.
  useEffect(() => {
    if (!asking) return;
    noRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') declineRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [asking]);

  if (yielding || !grant || !grant.attached) return null;

  if (grant.state === 'asking') {
    return (
      <div className="fixed inset-0 z-[55] flex items-center justify-center p-4" data-testid="video-grant-ask">
        <div className="absolute inset-0 bg-black/50" aria-hidden="true" onClick={onDecline} />
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="video-grant-title"
          aria-describedby="video-grant-body"
          className="relative w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
        >
          <div className="flex items-center gap-2 text-navy">
            <Video size={20} aria-hidden="true" />
            <h2 id="video-grant-title" className="text-lg font-semibold">
              {W.askTitle}
            </h2>
          </div>
          <div id="video-grant-body" className="mt-3 space-y-3 text-sm text-gray-700">
            <p>{W.askSees}</p>
            <p>{W.askNotStored}</p>
            <p>{W.askChoice}</p>
          </div>
          <div className="mt-5 flex flex-col gap-2 sm:flex-row-reverse">
            <button
              ref={noRef}
              type="button"
              onClick={onDecline}
              className="rounded-lg bg-navy px-4 py-2 text-sm font-medium text-white focus:outline-none focus:ring-2 focus:ring-royal focus:ring-offset-2"
              data-testid="video-grant-no"
            >
              {W.askNo}
            </button>
            <button
              type="button"
              onClick={onAccept}
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-800 focus:outline-none focus:ring-2 focus:ring-royal focus:ring-offset-2"
              data-testid="video-grant-yes"
            >
              {W.askYes}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // The camera is on, or on its way on: say so from the real track, and keep
  // the off button on screen. A track that is live when this component
  // believes otherwise still gets the bar: the button is the way out.
  const cameraLive = camera === 'on' || camera === 'unknown';
  if (grant.state === 'on' || grant.state === 'requesting' || cameraLive) {
    const label =
      grant.state === 'requesting' && !cameraLive
        ? W.requesting
        : camera === null
          ? PERCEPTION_LABELS.camera_on.full
          : PERCEPTION_LABELS[cameraLabelKey(camera)].full;
    return (
      <div
        className="fixed inset-x-0 top-0 z-[55] flex justify-center p-3"
        role="region"
        aria-label={W.regionLabel}
        data-testid="video-grant-bar"
        data-camera={camera ?? 'not-read'}
      >
        <div className="flex items-center gap-3 rounded-full border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-900 shadow">
          <Video size={16} aria-hidden="true" />
          <span role="status" aria-live="polite">
            {label}
          </span>
          <button
            type="button"
            onClick={onTurnOff}
            className="rounded-full bg-white px-3 py-1 text-sm font-medium text-gray-900 border border-gray-300 focus:outline-none focus:ring-2 focus:ring-royal"
            data-testid="video-grant-off"
          >
            {W.turnOff}
          </button>
        </div>
      </div>
    );
  }

  if (grant.notice) {
    return (
      <div className="fixed inset-x-0 top-0 z-[55] flex justify-center p-3" data-testid="video-grant-notice">
        <div
          className="flex items-center gap-3 rounded-full border border-gray-200 bg-gray-100 px-4 py-2 text-sm text-gray-800 shadow"
          role="status"
          aria-live="polite"
        >
          <VideoOff size={16} aria-hidden="true" />
          <span>{grant.notice === 'failed' ? W.failedNotice : PERCEPTION_LABELS.camera_off.full}</span>
          <button
            type="button"
            onClick={onDismissNotice}
            aria-label={W.dismissNotice}
            className="rounded-full p-1 focus:outline-none focus:ring-2 focus:ring-royal"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return null;
}
