import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/setup.ts'],
    env: {
      LIVEKIT_HOST: 'https://livekit.test',
      LIVEKIT_API_KEY: 'test-key',
      LIVEKIT_API_SECRET: 'test-secret',
      SESSION_SECRET: 'test-session-secret-at-least-32chars!!',
      // dotenv also loads server/.env in tests; pin what the headless/template
      // code reads so tests never reach the real Mongo or announce secret.
      MONGODB_URI: '',
      OPENPODS_ANNOUNCE_SECRET: 'test-announce-secret',
      STREAM_KEY_SECRET: '',
      // Clip and stream-stats reporting to the checker stays off in tests.
      STREAM_STATS_SECRET: '',
      // Points go to the checker: never the real one (test/helpers/fakeChecker.ts).
      POINTS_API_URL: '',
      POINTS_INTERNAL_SECRET: '',
      MEMBERSHIPS_API_URL: '',
    },
  },
});
