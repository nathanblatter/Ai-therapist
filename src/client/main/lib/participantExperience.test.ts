// The browser's read of the three participant-experience switches (harness
// PRD P1-P3). Two things are pinned here:
//   - fail-safe: anything but a clean `true` from the server is off;
//   - switch-off identity: with every switch off, the value App.tsx takes all
//     of its switch-dependent decisions from is exactly "as before".
import { describe, it, expect, vi } from 'vitest';
import {
  SURFACES_AS_BEFORE,
  acknowledgeOpeningContract,
  fetchOpeningContractStatus,
  fetchParticipantExperienceFlags,
  openingContractAvailable,
  openingContractDue,
  participantSurfaces,
  readOpeningContractStatus,
  type OpeningContractStatus,
} from './participantExperience';
import { PARTICIPANT_EXPERIENCE_OFF } from '../../../shared/participantExperience';
import { OPENING_CONTRACT_VERSION } from '../../../shared/participantWording';

const jsonResponse = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;
const status = (over: Partial<OpeningContractStatus> = {}): OpeningContractStatus => ({
  enabled: true,
  version: OPENING_CONTRACT_VERSION,
  acknowledged: false,
  ...over,
});

describe('fetchParticipantExperienceFlags is fail-safe', () => {
  it.each([
    ['a network failure', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', async () => jsonResponse({ error: 'x' }, false)],
    ['a 404 from an older server', async () => jsonResponse({}, false)],
    [
      'an HTML page where JSON was expected',
      async () => ({ ok: true, json: async () => Promise.reject(new SyntaxError('<')) }) as unknown as Response,
    ],
    ['null', async () => jsonResponse(null)],
    [
      'truthy strings',
      async () => jsonResponse({ openingContract: 'true', perceptionIndicator: 'on', honestEndings: 1 }),
    ],
  ])('%s leaves every switch off', async (_label, impl) => {
    expect(await fetchParticipantExperienceFlags(vi.fn(impl))).toEqual(PARTICIPANT_EXPERIENCE_OFF);
  });

  it('reads the switches the server says are on', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ openingContract: false, perceptionIndicator: true, honestEndings: true }),
    );
    expect(await fetchParticipantExperienceFlags(fetchImpl)).toEqual({
      openingContract: false,
      perceptionIndicator: true,
      honestEndings: true,
    });
    expect(fetchImpl).toHaveBeenCalledWith('/api/config/participant-experience', expect.anything());
  });
});

describe('switch-off identity', () => {
  it('every switch off: nothing is added and nothing is taken away', () => {
    expect(participantSurfaces(PARTICIPANT_EXPERIENCE_OFF, null)).toEqual(SURFACES_AS_BEFORE);
    // Whatever the contract endpoint says, the switch decides.
    expect(participantSurfaces(PARTICIPANT_EXPERIENCE_OFF, status())).toEqual(SURFACES_AS_BEFORE);
    expect(participantSurfaces(PARTICIPANT_EXPERIENCE_OFF, status({ acknowledged: true }))).toEqual(SURFACES_AS_BEFORE);
  });

  it('"as before" means: no new surface, and the old end toasts still shown', () => {
    expect(SURFACES_AS_BEFORE).toEqual({
      openingContractGate: false,
      howThisWorksLink: false,
      perceptionIndicator: false,
      endingHeader: false,
      startFailedNotice: false,
      legacyEndToasts: true,
      endOnInactivitySweep: false,
    });
  });

  it('each switch changes only its own surfaces', () => {
    expect(participantSurfaces({ ...PARTICIPANT_EXPERIENCE_OFF, perceptionIndicator: true }, null)).toEqual({
      ...SURFACES_AS_BEFORE,
      perceptionIndicator: true,
    });
    expect(participantSurfaces({ ...PARTICIPANT_EXPERIENCE_OFF, openingContract: true }, status())).toEqual({
      ...SURFACES_AS_BEFORE,
      openingContractGate: true,
      howThisWorksLink: true,
    });
    expect(participantSurfaces({ ...PARTICIPANT_EXPERIENCE_OFF, honestEndings: true }, null)).toEqual({
      ...SURFACES_AS_BEFORE,
      endingHeader: true,
      startFailedNotice: true,
      legacyEndToasts: false,
      endOnInactivitySweep: true,
    });
  });

  it('a switch value that is not exactly true is off', () => {
    const sloppy = {
      openingContract: 'yes',
      perceptionIndicator: 1,
      honestEndings: {},
    } as unknown as typeof PARTICIPANT_EXPERIENCE_OFF;
    expect(participantSurfaces(sloppy, status())).toEqual(SURFACES_AS_BEFORE);
  });
});

describe('when the contract is shown', () => {
  it('only with the switch on, the server agreeing, and no acknowledgement of this wording', () => {
    expect(openingContractDue(true, status())).toBe(true);
    expect(openingContractDue(false, status())).toBe(false);
    expect(openingContractDue(true, null)).toBe(false);
    expect(openingContractDue(true, status({ enabled: false }))).toBe(false);
    expect(openingContractDue(true, status({ acknowledged: true }))).toBe(false);
  });

  it('a stale page does not show (or record) wording the server has moved on from', () => {
    expect(openingContractDue(true, status({ version: '2099-01-01' }))).toBe(false);
  });

  it('the "How this works" link is offered whenever the contract is on, acknowledged or not', () => {
    expect(openingContractAvailable(true, status({ acknowledged: true }))).toBe(true);
    expect(openingContractAvailable(true, status())).toBe(true);
    expect(openingContractAvailable(false, status())).toBe(false);
    expect(openingContractAvailable(true, status({ enabled: false }))).toBe(false);
    expect(openingContractAvailable(true, null)).toBe(false);
  });
});

describe('the contract status read is fail-safe', () => {
  it('anything unreadable is "not enabled" (the participant goes straight on)', async () => {
    const off = { enabled: false, version: OPENING_CONTRACT_VERSION, acknowledged: false };
    expect(readOpeningContractStatus(null)).toEqual(off);
    expect(readOpeningContractStatus('nope')).toEqual(off);
    expect(readOpeningContractStatus({ enabled: 'true', acknowledged: 'true' })).toEqual(off);
    expect(await fetchOpeningContractStatus(vi.fn(async () => Promise.reject(new Error('offline'))))).toEqual(off);
    expect(await fetchOpeningContractStatus(vi.fn(async () => jsonResponse({}, false)))).toEqual(off);
  });

  it('reads a good answer', async () => {
    const body = { enabled: true, version: OPENING_CONTRACT_VERSION, acknowledged: true, acknowledgedAt: 'x' };
    expect(await fetchOpeningContractStatus(vi.fn(async () => jsonResponse(body)))).toEqual({
      enabled: true,
      version: OPENING_CONTRACT_VERSION,
      acknowledged: true,
    });
  });
});

describe('acknowledging', () => {
  it('sends the wording version this page shows', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, recorded: true }));
    expect(await acknowledgeOpeningContract(fetchImpl)).toEqual({ recorded: true });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/opening-contract/acknowledge',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: OPENING_CONTRACT_VERSION }) }),
    );
  });

  it('never throws: a failure is "not recorded", and the participant is not held up', async () => {
    expect(await acknowledgeOpeningContract(vi.fn(async () => Promise.reject(new Error('offline'))))).toEqual({
      recorded: false,
    });
    expect(await acknowledgeOpeningContract(vi.fn(async () => jsonResponse({ error: 'x' }, false)))).toEqual({
      recorded: false,
    });
    expect(await acknowledgeOpeningContract(vi.fn(async () => jsonResponse({ ok: true, recorded: false })))).toEqual({
      recorded: false,
    });
  });
});
