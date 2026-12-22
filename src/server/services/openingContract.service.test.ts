// The opening contract's acknowledgement record (harness PRD P1).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

const m = vi.hoisted(() => ({ insertOpeningContractAck: vi.fn(), getOpeningContractAck: vi.fn() }));
vi.mock('../db/openingContract.queries.js', () => ({
  insertOpeningContractAck: m.insertOpeningContractAck,
  getOpeningContractAck: m.getOpeningContractAck,
  isMissingTable: (err: unknown) => (err as { code?: string } | null)?.code === '42P01',
}));

import {
  acknowledgeOpeningContract,
  getOpeningContractStatus,
  openingContractBodyHash,
  type OpeningContractSessionState,
} from './openingContract.service.js';
import { OPENING_CONTRACT_VERSION, openingContractText } from '../../shared/participantWording.js';

const AT = new Date('2026-12-22T10:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  m.insertOpeningContractAck.mockResolvedValue({ acknowledged_at: AT });
  m.getOpeningContractAck.mockResolvedValue(null);
});

describe('acknowledging', () => {
  it('records who, the wording version and a hash of the exact text, and the time the database gave', async () => {
    const session: OpeningContractSessionState = { userId: 42 };
    const result = await acknowledgeOpeningContract(session, OPENING_CONTRACT_VERSION);
    expect(m.insertOpeningContractAck).toHaveBeenCalledExactlyOnceWith({
      userId: 42,
      contractVersion: OPENING_CONTRACT_VERSION,
      bodyHash: createHash('sha256').update(openingContractText(), 'utf8').digest('hex'),
    });
    expect(result).toEqual({
      ok: true,
      version: OPENING_CONTRACT_VERSION,
      acknowledgedAt: AT.toISOString(),
      recorded: true,
    });
    expect(session).toMatchObject({
      openingContractVersion: OPENING_CONTRACT_VERSION,
      openingContractAckAt: AT.toISOString(),
    });
    expect(openingContractBodyHash()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an anonymous browser session is recorded with no user', async () => {
    await acknowledgeOpeningContract({}, OPENING_CONTRACT_VERSION);
    expect(m.insertOpeningContractAck).toHaveBeenCalledWith(expect.objectContaining({ userId: null }));
  });

  it.each([
    ['an older wording', '2020-01-01'],
    ['nothing', undefined],
    ['not a string', 7],
  ])('%s is refused and nothing is recorded', async (_label, version) => {
    const session: OpeningContractSessionState = {};
    expect(await acknowledgeOpeningContract(session, version)).toEqual({
      ok: false,
      reason: 'stale_version',
      currentVersion: OPENING_CONTRACT_VERSION,
    });
    expect(m.insertOpeningContractAck).not.toHaveBeenCalled();
    expect(session.openingContractVersion).toBeUndefined();
  });

  it.each([
    ['migration 144 not applied', Object.assign(new Error('relation does not exist'), { code: '42P01' })],
    ['the database down', new Error('db down')],
  ])('%s: the participant is not held up, and the answer says it was not recorded', async (_label, err) => {
    m.insertOpeningContractAck.mockRejectedValue(err);
    const session: OpeningContractSessionState = { userId: 42 };
    const result = await acknowledgeOpeningContract(session, OPENING_CONTRACT_VERSION);
    expect(result).toMatchObject({ ok: true, recorded: false });
    // Not shown twice in this sitting.
    expect(session.openingContractVersion).toBe(OPENING_CONTRACT_VERSION);
  });
});

describe('has this participant acknowledged the current wording?', () => {
  it('no', async () => {
    expect(await getOpeningContractStatus({ userId: 42 })).toEqual({
      version: OPENING_CONTRACT_VERSION,
      acknowledged: false,
      acknowledgedAt: null,
    });
  });

  it('yes, on this browser session, without a lookup', async () => {
    const session = {
      userId: 42,
      openingContractVersion: OPENING_CONTRACT_VERSION,
      openingContractAckAt: AT.toISOString(),
    };
    expect(await getOpeningContractStatus(session)).toEqual({
      version: OPENING_CONTRACT_VERSION,
      acknowledged: true,
      acknowledgedAt: AT.toISOString(),
    });
    expect(m.getOpeningContractAck).not.toHaveBeenCalled();
  });

  it('yes, on another device: the stored acknowledgement is found, so it is shown once per participant', async () => {
    m.getOpeningContractAck.mockResolvedValue({ contract_version: OPENING_CONTRACT_VERSION, acknowledged_at: AT });
    const session: OpeningContractSessionState = { userId: 42 };
    expect(await getOpeningContractStatus(session)).toMatchObject({
      acknowledged: true,
      acknowledgedAt: AT.toISOString(),
    });
    expect(m.getOpeningContractAck).toHaveBeenCalledWith(42, OPENING_CONTRACT_VERSION);
    expect(session.openingContractVersion).toBe(OPENING_CONTRACT_VERSION);
  });

  it('an acknowledgement of an OLDER wording does not count: the new text is shown once', async () => {
    const session = { userId: 42, openingContractVersion: '2020-01-01', openingContractAckAt: 'then' };
    expect(await getOpeningContractStatus(session)).toMatchObject({ acknowledged: false, acknowledgedAt: null });
  });

  it('an anonymous session is not looked up', async () => {
    expect((await getOpeningContractStatus({})).acknowledged).toBe(false);
    expect(m.getOpeningContractAck).not.toHaveBeenCalled();
  });

  it('a failed lookup never throws: the screen is simply shown again', async () => {
    m.getOpeningContractAck.mockRejectedValue(new Error('db down'));
    await expect(getOpeningContractStatus({ userId: 42 })).resolves.toMatchObject({ acknowledged: false });
  });
});
