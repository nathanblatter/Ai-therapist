// Vitest setup file: no test writes a version record by accident.
//
// The session-start routes call recordSessionConfigInBackground
// (services/sessionConfigRecord.service.ts, PRD R1) fire-and-forget. Left
// real, every route test that starts a session would read the configuration
// and write through db/sessionConfigRecords.queries.js in the background,
// which imports the pool directly: most route tests mock db/index.js, not
// config/db.js, and config/db.js loads dotenv, so on a developer machine that
// write would be aimed at whatever DATABASE_URL the checkout's .env names.
//
// Only the fire-and-forget trigger is replaced. recordSessionConfig, the
// builder and the rest of the module stay real, so the service's own tests
// (which inject their dependencies) are unaffected. A test that wants to
// assert the trigger mocks the module itself; its vi.mock replaces this one.
import { vi } from 'vitest';

vi.mock('../services/sessionConfigRecord.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sessionConfigRecord.service.js')>()),
  recordSessionConfigInBackground: vi.fn(),
}));
