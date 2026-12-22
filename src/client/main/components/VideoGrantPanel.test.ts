// The camera question and the camera-on bar as rendered (video prototype:
// stage only, not part of the study).
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import VideoGrantPanel from './VideoGrantPanel';
import { PERCEPTION_LABELS, VIDEO_PROTOTYPE_WORDING as W } from '../../../shared/participantWording';
import type { VideoGrantSnapshot } from '../lib/videoGrant';
import type { CameraPerception } from '../lib/perception';

const noop = () => {};
const render = (grant: VideoGrantSnapshot | null, camera: CameraPerception | null = null, yielding = false) =>
  renderToStaticMarkup(
    createElement(VideoGrantPanel, {
      grant,
      camera,
      yielding,
      onAccept: noop,
      onDecline: noop,
      onTurnOff: noop,
      onDismissNotice: noop,
    }),
  );
const snap = (over: Partial<VideoGrantSnapshot>): VideoGrantSnapshot => ({
  attached: true,
  state: 'idle',
  track: null,
  notice: null,
  ...over,
});
const text = (html: string) => html.replace(/&#x27;/g, "'");

describe('VideoGrantPanel', () => {
  it('renders nothing outside the prototype: no grant, or a call without video', () => {
    expect(render(null)).toBe('');
    expect(render(null, 'on')).toBe('');
    for (const state of ['idle', 'asking', 'requesting', 'on'] as const) {
      expect(render(snap({ attached: false, state }), 'on')).toBe('');
    }
  });

  it('renders nothing while there is no grant and the camera is off', () => {
    expect(render(snap({}), 'off')).toBe('');
    expect(render(snap({}), null)).toBe('');
  });

  it('the question: what the assistant sees, nothing stored, no is fine, stop any time, same without it', () => {
    const html = text(render(snap({ state: 'asking' }), 'off'));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    for (const line of [W.askTitle, W.askSees, W.askNotStored, W.askChoice, W.askNo, W.askYes]) {
      expect(html).toContain(line);
    }
    // No camera-on wording and no off button while only the question is up.
    expect(html).not.toContain(W.turnOff);
    expect(html).not.toContain(PERCEPTION_LABELS.camera_on.full);
  });

  it('no is the default: it is the primary button and comes first in the markup', () => {
    const html = render(snap({ state: 'asking' }), 'off');
    const no = html.indexOf('data-testid="video-grant-no"');
    const yes = html.indexOf('data-testid="video-grant-yes"');
    expect(no).toBeGreaterThan(-1);
    expect(yes).toBeGreaterThan(no);
    const button = (testId: string) => new RegExp(`<button[^>]*data-testid="${testId}"`).exec(html)?.[0] ?? '';
    expect(button('video-grant-no')).toContain('bg-navy');
    expect(button('video-grant-yes')).not.toContain('bg-navy');
  });

  it('camera on: the line is the indicator wording for the REAL camera state, with the off button', () => {
    const html = render(snap({ state: 'on' }), 'on');
    expect(html).toContain('data-testid="video-grant-bar"');
    expect(html).toContain('data-camera="on"');
    expect(html).toContain(PERCEPTION_LABELS.camera_on.full);
    expect(html).toContain(`>${W.turnOff}</button>`);
    expect(html).toContain('role="status"');
  });

  it('the grant says on but the track says otherwise: the words follow the track, and the off button stays', () => {
    const off = render(snap({ state: 'on' }), 'off');
    expect(off).toContain(PERCEPTION_LABELS.camera_off.full);
    expect(off).not.toContain(PERCEPTION_LABELS.camera_on.full);
    expect(off).toContain(W.turnOff);
    const unknown = render(snap({ state: 'on' }), 'unknown');
    expect(unknown).toContain(PERCEPTION_LABELS.camera_unknown.full);
    expect(unknown).toContain(W.turnOff);
  });

  it('the track is live while no grant is open (it should never be): the bar and the off button still show', () => {
    const html = render(snap({ state: 'idle' }), 'on');
    expect(html).toContain(PERCEPTION_LABELS.camera_on.full);
    expect(html).toContain(W.turnOff);
  });

  it('while the browser is asking: says so, and the off button is already there', () => {
    const html = render(snap({ state: 'requesting' }), 'off');
    expect(html).toContain(W.requesting);
    expect(html).toContain(W.turnOff);
  });

  it('after it ended: "Camera off"; after it failed: the exercise continues without it', () => {
    const off = text(render(snap({ notice: 'off' }), 'off'));
    expect(off).toContain(PERCEPTION_LABELS.camera_off.full);
    expect(off).toContain(`aria-label="${W.dismissNotice}"`);
    expect(off).not.toContain(W.turnOff);
    expect(text(render(snap({ notice: 'failed' }), 'off'))).toContain(W.failedNotice);
  });

  it('another screen takes precedence (a crisis card, a safety plan, an ending): nothing is drawn, whatever the grant says', () => {
    for (const state of ['idle', 'asking', 'requesting', 'on'] as const) {
      for (const camera of [null, 'on', 'off', 'unknown'] as const) {
        expect(render(snap({ state }), camera, true), `${state}/${camera}`).toBe('');
      }
    }
    expect(render(snap({ notice: 'off' }), 'off', true)).toBe('');
    expect(render(snap({ notice: 'failed' }), 'off', true)).toBe('');
  });

  it('sits above the exercise overlay (z-50) and below every blocking screen (z-60 and up)', () => {
    for (const html of [
      render(snap({ state: 'asking' }), 'off'),
      render(snap({ state: 'on' }), 'on'),
      render(snap({ notice: 'off' }), 'off'),
    ]) {
      const layers = [...html.matchAll(/z-\[(\d+)\]|z-(\d+)/g)].map((m) => Number(m[1] ?? m[2]));
      expect(layers.length).toBeGreaterThan(0);
      for (const z of layers) {
        expect(z).toBeGreaterThan(50);
        expect(z).toBeLessThan(60);
      }
    }
  });

  it('icons, not emoji, and never a video element', () => {
    for (const html of [
      render(snap({ state: 'asking' }), 'off'),
      render(snap({ state: 'on' }), 'on'),
      render(snap({ notice: 'off' }), 'off'),
    ]) {
      expect(/\p{Extended_Pictographic}/u.test(html)).toBe(false);
      expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
      expect(html).not.toMatch(/<video|<canvas|<img/);
    }
  });
});
