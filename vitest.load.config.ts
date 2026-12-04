import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config';

/** The relay load test (#99): `npm run test:relay-load`. Kept out of the
 * unit suite, which never matches *.load.ts. */
export default mergeConfig(base, defineConfig({
  test: {
    include: ['relay/load/**/*.load.ts'],
    environment: 'node',
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
}));
