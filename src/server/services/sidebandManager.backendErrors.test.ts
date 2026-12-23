// Refusing a backend update names what was asked for (admins see this message).
import { expect, it, vi } from 'vitest';

vi.mock('ws', () => ({ default: Object.assign(vi.fn(), { OPEN: 1 }) }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({}));

import { sidebandManager, LiveDelegationUnsupportedError } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;

it('names the operation it was given, and the default when given none', async () => {
  sb.sessions.set('s', { delegationMode: 'client' });
  await expect(sidebandManager.updateDelegation('s', {}, 'Switching language')).rejects.toThrow(/Switching language/);
  const err = await sidebandManager.updateDelegation('s', {}).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(LiveDelegationUnsupportedError);
  expect((err as Error).message).toMatch(/Updating the backend configuration/);
  sb.sessions.clear();
});
