import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISCONNECT_GRACE_MS, playAssistantAudio, watchConnection } from './liveConnection';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('watchConnection', () => {
  const pc = { connectionState: 'new', onconnectionstatechange: null as (() => void) | null };
  const intercept = vi.fn(() => false);
  const lost = vi.fn();
  const go = (state: string) => {
    pc.connectionState = state;
    pc.onconnectionstatechange?.();
  };
  const watch = () => watchConnection(pc as unknown as RTCPeerConnection, { intercept, lost });

  beforeEach(() => {
    vi.useFakeTimers();
    pc.connectionState = 'new';
    pc.onconnectionstatechange = null;
    intercept.mockReset().mockReturnValue(false);
    lost.mockReset();
  });

  it('reports a failure at once, and only once when a grace period was running', () => {
    watch();
    go('connected');
    go('disconnected');
    go('failed');
    expect(lost.mock.calls).toEqual([[{ kind: 'failed' }]]);
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(lost).toHaveBeenCalledOnce();
  });

  it('gives a drop its full grace period', () => {
    watch();
    go('disconnected');
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
    expect(lost).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(lost.mock.calls).toEqual([[{ kind: 'not_recovered', state: 'disconnected' }]]);
  });

  it('a repeated drop does not restart the grace period', () => {
    watch();
    go('disconnected');
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
    go('disconnected');
    vi.advanceTimersByTime(1);
    expect(lost).toHaveBeenCalledOnce();
  });

  it('says nothing about a drop that healed', () => {
    watch();
    go('disconnected');
    go('connected');
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(lost).not.toHaveBeenCalled();
    go('disconnected'); // a later drop has a grace period of its own
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(lost).toHaveBeenCalledOnce();
  });

  it('says nothing when the connection is no longer down at the end, or was closed', () => {
    watch();
    go('disconnected');
    pc.connectionState = 'closed';
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(lost).not.toHaveBeenCalled();
  });

  it.each(['failed', 'disconnected'])('leaves a %s connection to whoever intercepts it', (state) => {
    intercept.mockReturnValue(true);
    watch();
    go('connected');
    expect(intercept).not.toHaveBeenCalled();
    go(state);
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(lost).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports nothing once stopped, a running grace period included', () => {
    const watching = watch();
    go('disconnected');
    watching.stop();
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    go('failed');
    expect(lost).not.toHaveBeenCalled();
  });
});

/** Node's removeEventListener ignores a boolean `true` for capture, which every browser honours. */
class PageEvents extends EventTarget {
  override removeEventListener(type: string, listener: EventListener, capture?: boolean) {
    super.removeEventListener(type, listener, { capture });
  }
}

describe('playAssistantAudio', () => {
  let page: EventTarget;
  const track = { readyState: 'live' };
  const play = vi.fn<() => Promise<void>>();
  const onRefused = vi.fn();
  let current: boolean;
  const refusal = (name: string) => Object.assign(new Error('no'), { name });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const touch = async (type = 'pointerup') => {
    page.dispatchEvent(new Event(type));
    await settle();
  };
  const begin = async () => {
    playAssistantAudio({ play } as unknown as HTMLAudioElement, track as MediaStreamTrack, {
      isCurrent: () => current,
      onRefused,
    });
    await settle();
  };

  beforeEach(() => {
    page = new PageEvents();
    vi.stubGlobal('window', page);
    track.readyState = 'live';
    current = true;
    play.mockReset().mockResolvedValue();
    onRefused.mockReset();
  });

  it('plays, and listens for nothing', async () => {
    await begin();
    await touch();
    expect(play).toHaveBeenCalledOnce();
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('a play overtaken by a newer source is not a refusal', async () => {
    play.mockRejectedValueOnce(refusal('AbortError'));
    await begin();
    await touch();
    expect(play).toHaveBeenCalledOnce();
    expect(onRefused).not.toHaveBeenCalled();
  });

  it.each(['pointerup', 'touchend', 'click', 'keydown'])('retries on %s until one plays', async (type) => {
    play.mockRejectedValueOnce(refusal('NotAllowedError')).mockRejectedValueOnce(refusal('NotAllowedError'));
    await begin();
    expect(onRefused.mock.calls).toEqual([['NotAllowedError']]);
    await touch('pointerdown'); // grants no activation on a touch screen
    expect(play).toHaveBeenCalledTimes(1);
    await touch(type); // refused again
    await touch(type); // plays
    await touch(type);
    expect(play).toHaveBeenCalledTimes(3);
    expect(onRefused).toHaveBeenCalledOnce();
  });

  it.each([
    ['the call has ended', () => (track.readyState = 'ended')],
    ['another call owns the sound', () => (current = false)],
  ])('stops retrying when %s', async (_why, over) => {
    play.mockRejectedValueOnce(refusal('NotAllowedError'));
    await begin();
    over();
    await touch();
    track.readyState = 'live';
    current = true;
    await touch(); // no longer listening
    expect(play).toHaveBeenCalledOnce();
  });
});
