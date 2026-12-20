import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: __dirname,
    include: ['swallowed.fixture.ts'],
    setupFiles: ['../../setup/network-guard.ts'],
  },
});
