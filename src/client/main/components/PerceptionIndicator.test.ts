// The perception indicator as rendered (harness PRD P2): accessible, not
// colour-only, no camera unless a camera state exists, and nothing at all
// without a snapshot (which is what the switch being off produces).
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PerceptionIndicator, { usePerception } from './PerceptionIndicator';
import { PERCEPTION_LABELS, PERCEPTION_REGION_LABEL } from '../../../shared/participantWording';
import type { MicPerception, PerceptionSnapshot } from '../lib/perception';

const render = (snapshot: PerceptionSnapshot | null) =>
  renderToStaticMarkup(createElement(PerceptionIndicator, { snapshot }));

const MIC_STATES: MicPerception[] = [
  'listening',
  'muted_by_you',
  'muted_by_device',
  'disconnected',
  'not_in_use',
  'reconnecting',
  'unknown',
];

describe('PerceptionIndicator', () => {
  it('renders nothing without a snapshot', () => {
    expect(render(null)).toBe('');
  });

  it('is a polite live region with a name, and takes no focus', () => {
    const html = render({ mic: 'listening', camera: null });
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain(`aria-label="${PERCEPTION_REGION_LABEL}"`);
    expect(html).not.toContain('tabindex');
    expect(html).not.toContain('<button');
  });

  it.each(MIC_STATES)('%s: its own words (short on screen, full for a screen reader) and an icon', (mic) => {
    const html = render({ mic, camera: null });
    const key = `mic_${mic}` as keyof typeof PERCEPTION_LABELS;
    expect(html).toContain(`data-state="mic-${mic}"`);
    expect(html).toContain(`<span aria-hidden="true">${PERCEPTION_LABELS[key].short}</span>`);
    expect(html).toContain(`<span class="sr-only">${PERCEPTION_LABELS[key].full}</span>`);
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it('not colour-only: listening, the muted states and the unsure states have different icons', () => {
    const icon = (mic: MicPerception) => /<svg.*?<\/svg>/s.exec(render({ mic, camera: null }))?.[0];
    expect(icon('listening')).not.toBe(icon('muted_by_you'));
    expect(icon('listening')).not.toBe(icon('unknown'));
    expect(icon('muted_by_you')).not.toBe(icon('unknown'));
    expect(icon('reconnecting')).toBe(icon('unknown'));
  });

  it('unknown is never rendered as off or muted', () => {
    for (const mic of ['unknown', 'reconnecting'] as const) {
      const html = render({ mic, camera: null });
      expect(html).toContain('not confirmed');
      expect(html).not.toMatch(/Mic muted|Mic off|cannot hear you/);
    }
  });

  it('no camera is shown while there is no camera state (always, today)', () => {
    for (const mic of MIC_STATES) {
      const html = render({ mic, camera: null });
      expect(html).not.toMatch(/camera/i);
      expect(html).not.toContain('data-state="camera-');
    }
  });

  it('a camera state, if a later prototype supplies one, gets its own pill', () => {
    expect(render({ mic: 'listening', camera: 'on' })).toContain('data-state="camera-on"');
    expect(render({ mic: 'listening', camera: 'off' })).toContain(PERCEPTION_LABELS.camera_off.short);
    expect(render({ mic: 'listening', camera: 'unknown' })).toContain(PERCEPTION_LABELS.camera_unknown.short);
  });

  it('has no emoji', () => {
    for (const mic of MIC_STATES)
      expect(/\p{Extended_Pictographic}/u.test(render({ mic, camera: 'unknown' }))).toBe(false);
  });
});

describe('usePerception with the switch off', () => {
  it('returns null, so the indicator renders nothing, and never asks for the connection', () => {
    let asked = 0;
    function Probe() {
      const snapshot = usePerception({
        enabled: false,
        mode: 'voice',
        localStream: null,
        getConnection: () => {
          asked += 1;
          return 'connected';
        },
      });
      return createElement(PerceptionIndicator, { snapshot });
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe('');
    expect(asked).toBe(0);
  });
});
