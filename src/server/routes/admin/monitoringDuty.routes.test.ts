// Safety-monitoring duty (harness PRD R3): a researcher's own, explicit,
// audit-logged declaration. Deny by default: nothing but a POST carrying
// declared: true starts it, and a declaration that could not be recorded is
// an error, never duty.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../../db/index.js', () => db);

import monitoringDutyRoutes, { leaveLiveRoomsAfterDuty } from './monitoringDuty.routes.js';

function appAs(role: string | null) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = role
      ? { userId: 7, userRole: role, username: 'r' }
      : {};
    next();
  });
  app.use(monitoringDutyRoutes());
  return app;
}

const URL = '/admin/api/monitoring-duty';
const OFF = { onDuty: false, since: null, expiresAt: null };
const ON = { onDuty: true, since: '2026-12-22T10:00:00.000Z', expiresAt: '2026-12-22T18:00:00.000Z' };
const g = global as unknown as { io?: unknown };

beforeEach(() => {
  vi.clearAllMocks();
  db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
  db.getMonitoringDuty.mockResolvedValue(OFF);
  db.recordMonitoringDuty.mockResolvedValue(undefined);
  db.getSessionGateStates.mockResolvedValue(new Map());
});
afterEach(() => {
  delete g.io;
});

describe('who may declare', () => {
  it.each(['therapist', 'caseworker', 'participant'])('%s: 403 on every verb, nothing recorded', async (role) => {
    expect((await request(appAs(role)).get(URL)).status).toBe(403);
    expect((await request(appAs(role)).post(URL).send({ declared: true })).status).toBe(403);
    expect((await request(appAs(role)).delete(URL)).status).toBe(403);
    expect(db.recordMonitoringDuty).not.toHaveBeenCalled();
  });

  it('anonymous: 401', async () => {
    expect((await request(appAs(null)).post(URL).send({ declared: true })).status).toBe(401);
    expect(db.recordMonitoringDuty).not.toHaveBeenCalled();
  });
});

describe('a researcher', () => {
  it('is off duty until they say otherwise; reading the state records nothing', async () => {
    const res = await request(appAs('researcher')).get(URL);
    expect(res.body).toEqual({ gate_enabled: true, on_duty: false, since: null, expires_at: null });
    expect(db.recordMonitoringDuty).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ declared: 'true' }], [{ declared: 1 }], [{ declared: false }]])(
    'POST %o is not a declaration: 400, nothing recorded',
    async (body) => {
      const res = await request(appAs('researcher')).post(URL).send(body);
      expect(res.status).toBe(400);
      expect(db.recordMonitoringDuty).not.toHaveBeenCalled();
    },
  );

  it('POST { declared: true } writes the audit row for the caller and returns the state', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON);
    const res = await request(appAs('researcher')).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
    expect(db.recordMonitoringDuty).toHaveBeenCalledWith(7, 'researcher', 'monitoring_duty_start', expect.any(Object));
    expect(res.body).toEqual({ gate_enabled: true, on_duty: true, since: ON.since, expires_at: ON.expiresAt });
  });

  it('a declaration that could not be recorded is a 500 that says so', async () => {
    db.recordMonitoringDuty.mockRejectedValue(new Error('insert failed'));
    const res = await request(appAs('researcher')).post(URL).send({ declared: true });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/NOT recorded/);
  });

  it('DELETE writes the end row', async () => {
    const res = await request(appAs('researcher')).delete(URL);
    expect(res.status).toBe(200);
    expect(db.recordMonitoringDuty).toHaveBeenCalledWith(7, 'researcher', 'monitoring_duty_end', {});
    expect(res.body.on_duty).toBe(false);
  });
});

describe('ending duty takes the researcher out of live rooms', () => {
  function fakeIo(rooms: string[]) {
    const socket = { rooms: new Set(rooms), leave: vi.fn((room: string) => socket.rooms.delete(room)) };
    const fetchSockets = vi.fn(async () => [socket]);
    const inFn = vi.fn(() => ({ fetchSockets }));
    g.io = { in: inFn };
    return { socket, inFn };
  }

  it('leaves unflagged session rooms; keeps a flagged session and every other room', async () => {
    const { socket, inFn } = fakeIo(['sock1', 'user:7', 'admin:org:1', 'session:live', 'session:flagged']);
    db.getSessionGateStates.mockResolvedValue(
      new Map([
        ['live', { status: 'active', crisisFlagged: false }],
        ['flagged', { status: 'active', crisisFlagged: true }],
      ]),
    );
    await request(appAs('researcher')).delete(URL);
    expect(inFn).toHaveBeenCalledWith('user:7');
    expect([...socket.rooms].sort()).toEqual(['admin:org:1', 'session:flagged', 'sock1', 'user:7']);
  });

  it('gate off: no room is touched', async () => {
    db.getSystemConfigByKey.mockResolvedValue(null);
    const { socket } = fakeIo(['session:live']);
    await leaveLiveRoomsAfterDuty(7);
    expect(socket.leave).not.toHaveBeenCalled();
  });

  it('a failure here does not fail the request', async () => {
    fakeIo(['session:live']);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).delete(URL);
    expect(res.status).toBe(200);
  });
});
