// Safety-monitoring duty and the staff live feed's duty rooms (harness audit
// row 14): the order in which ending duty takes sockets out of the rooms and
// records the end, and that none of it happens with the gate off.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const order: string[] = [];
const db = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../../db/index.js', () => db);
const feed = vi.hoisted(() => ({ endDutyMemberships: vi.fn(), announceDutyChange: vi.fn() }));
vi.mock('../../utils/staffFeedGate.js', () => feed);

import monitoringDutyRoutes from './monitoringDuty.routes.js';

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: 7, userRole: 'researcher' };
    next();
  });
  a.use(monitoringDutyRoutes());
  return a;
}
const URL = '/admin/api/monitoring-duty';

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
  db.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
  db.getSessionGateStates.mockResolvedValue(new Map());
  db.getIrbStudyOrgId.mockResolvedValue(1);
  db.recordMonitoringDuty.mockImplementation(async () => {
    order.push('recorded');
  });
  feed.endDutyMemberships.mockImplementation(async () => {
    order.push('left-rooms');
  });
  feed.announceDutyChange.mockImplementation(async () => {
    order.push('announced');
    return 'single';
  });
});

describe('DELETE /admin/api/monitoring-duty', () => {
  it('gate on: the duty rooms are left (in every server process) BEFORE the end is recorded; then every process is told it is recorded', async () => {
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(200);
    expect(order).toEqual(['left-rooms', 'recorded', 'announced']);
    expect(feed.endDutyMemberships).toHaveBeenCalledWith(7);
    expect(feed.announceDutyChange).toHaveBeenCalledWith(7);
  });

  it('the end could not be recorded: the rooms were left, nothing is announced, and the request fails', async () => {
    db.recordMonitoringDuty.mockRejectedValue(new Error('db down'));
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(500);
    expect(order).toEqual(['left-rooms']);
  });

  it('gate off: the route is what it was; the duty rooms are not touched', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(200);
    expect(order).toEqual(['recorded']);
    expect(feed.endDutyMemberships).not.toHaveBeenCalled();
    expect(feed.announceDutyChange).not.toHaveBeenCalled();
  });
});

describe('POST /admin/api/monitoring-duty', () => {
  it('the declaration is recorded first, then applied to the live sockets of every server process, before the answer', async () => {
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
    expect(order).toEqual(['recorded', 'announced']);
    expect(feed.announceDutyChange).toHaveBeenCalledWith(7);
  });

  it('gate off: recorded, and nothing is announced or applied', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
    expect(order).toEqual(['recorded']);
  });

  it('a declaration that could not be recorded is not applied', async () => {
    db.recordMonitoringDuty.mockRejectedValue(new Error('db down'));
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(500);
    expect(feed.announceDutyChange).not.toHaveBeenCalled();
  });

  it('a failure to apply it does not fail the declaration', async () => {
    feed.announceDutyChange.mockRejectedValue(new Error('boom'));
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
  });
});
