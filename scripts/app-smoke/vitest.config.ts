// Runs scripts/app-smoke/app.smoke.test.ts (the participant page in headless
// Chromium, ai-therapist-459). Not part of `npm test`.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/app-smoke/*.smoke.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000, // the first hook builds the client
    env: { NODE_ENV: 'test', OPENAI_API_KEY: '' },
  },
});
