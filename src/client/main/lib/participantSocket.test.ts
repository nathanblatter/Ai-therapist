// The participant's socket when a server that has just started refuses it
// (503, server/middleware/switchReadinessGate.ts) for longer than its ten
// attempts: it must keep trying, because the session is still going on.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => {
  type Handler = (arg?: unknown) => void;
  const make = () => {
    const handlers = new Map<string, Handler[]>();
    return {
      on: (e: string, f: Handler) => void handlers.set(e, [...(handlers.get(e) ?? []), f]),
      fire: (e: string, arg?: unknown) => handlers.get(e)?.forEach((f) => f(arg)),
    };
  };
  const manager = make();
  const socket = { ...make(), io: manager, active: true, connected: false, connect: vi.fn(), emit: vi.fn() };
  return { manager, socket };
});
vi.mock('socket.io-client', () => ({ io: () => fake.socket }));
vi.mock('../utils/telemetry', () => ({ reportClientEvent: vi.fn() }));
vi.mock('./accountSignedOut', () => ({ watchAccountSignedOut: vi.fn() }));

import { createParticipantSocket, NOT_READY_RECONNECT_MS } from './participantSocket';

const failWith = (description: unknown) => {
  fake.socket.fire('connect_error', Object.assign(new Error('xhr poll error'), { description }));
  fake.manager.fire('reconnect_failed');
  vi.advanceTimersByTime(NOT_READY_RECONNECT_MS);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fake.socket.active = true;
  fake.socket.connect.mockClear();
  createParticipantSocket('s1', 'test');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('participant socket after its last attempt', () => {
  it('starts again when the server answered 503', () => {
    failWith(503);
    expect(fake.socket.connect).toHaveBeenCalled();
  });

  it('gives up as before on any other failure', () => {
    failWith(502);
    failWith(undefined);
    expect(fake.socket.connect).not.toHaveBeenCalled();
  });

  it('does not come back once the page has let go of it', () => {
    fake.socket.active = false;
    failWith(503);
    expect(fake.socket.connect).not.toHaveBeenCalled();
  });
});
