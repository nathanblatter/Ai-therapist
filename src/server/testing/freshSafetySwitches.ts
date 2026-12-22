// Vitest setup file: every test starts with no safety switch read.
//
// The safety switch substrate (utils/safetySwitches.ts) remembers the last
// value it read for each switch, on purpose: a switch that was read as on
// stays on when a later read fails. Inside one test file that memory would
// carry from one test into the next, and a test of "the row cannot be read"
// would find the value an earlier test left behind.
//
// The substrate registers its own reset on globalThis when it is loaded in a
// Vitest run; this calls it if it is there. Nothing is imported here, so a
// suite that never touches a switch does not load the substrate, and a suite
// that mocks it is unaffected.
import { beforeEach } from 'vitest';

beforeEach(() => {
  (globalThis as { __safetySwitchesNewTest?: () => void }).__safetySwitchesNewTest?.();
});
