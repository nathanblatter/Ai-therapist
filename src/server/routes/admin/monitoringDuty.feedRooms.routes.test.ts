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
const feed = vi.hoisted(() => ({ endDutyMemberships: vi.fn(), refreshDutyMemberships: vi.fn() }));
vi.mock('../../utils/staffFeedGate.js', () => feed);
const org = vi.hoisted(() => ({ orgIdFor: vi.fn() }));
vi.mock('../../middleware/org.js', () => org);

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
  feed.refreshDutyMemberships.mockImplementation(async () => {
    order.push('refreshed');
  });
  org.orgIdFor.mockResolvedValue(5);
});

describe('DELETE /admin/api/monitoring-duty', () => {
  it('gate on: the duty rooms are left BEFORE the end is recorded, and again after', async () => {
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(200);
    expect(order).toEqual(['left-rooms', 'recorded', 'left-rooms']);
    expect(feed.endDutyMemberships).toHaveBeenCalledWith(undefined, 7, ['researchers:org:5']);
  });

  it('the irb-study organization names its own room', async () => {
    org.orgIdFor.mockResolvedValue(1);
    await request(app()).delete(URL);
    expect(feed.endDutyMemberships).toHaveBeenCalledWith(undefined, 7, ['admin-broadcast']);
  });

  it('the organization cannot be resolved: local sockets are still removed and the end is still recorded', async () => {
    org.orgIdFor.mockRejectedValue(new Error('db down'));
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(200);
    expect(order).toEqual(['left-rooms', 'recorded', 'left-rooms']);
    expect(feed.endDutyMemberships).toHaveBeenCalledWith(undefined, 7, []);
  });

  it('gate off: the route is what it was; the duty rooms are not touched', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    const res = await request(app()).delete(URL);
    expect(res.status).toBe(200);
    expect(order).toEqual(['recorded']);
    expect(org.orgIdFor).not.toHaveBeenCalled();
  });
});

describe('POST /admin/api/monitoring-duty', () => {
  it('the declaration is recorded first, then applied to the live sockets', async () => {
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
    expect(order).toEqual(['recorded', 'refreshed']);
    expect(feed.refreshDutyMemberships).toHaveBeenCalledWith(7);
  });

  it('a declaration that could not be recorded is not applied', async () => {
    db.recordMonitoringDuty.mockRejectedValue(new Error('db down'));
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(500);
    expect(feed.refreshDutyMemberships).not.toHaveBeenCalled();
  });

  it('a failure to apply it does not fail the declaration', async () => {
    feed.refreshDutyMemberships.mockRejectedValue(new Error('boom'));
    const res = await request(app()).post(URL).send({ declared: true });
    expect(res.status).toBe(200);
  });
});
