import { defineConfig } from 'vitest/config';

// Tests that call real CLIs live in test/live and only run when GA_LIVE=1.
const live = process.env.GA_LIVE === '1';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: live ? ['node_modules/**'] : ['node_modules/**', 'test/live/**'],
  },
});
