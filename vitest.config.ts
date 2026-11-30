import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    // PRoot/Alpine ARM64 can be slow: the STDIO child loads through tsx and
    // may need >20s to answer its first request when tests run in parallel.
    testTimeout: 60000,
    hookTimeout: 60000,
    restoreMocks: true,
    clearMocks: true
  }
});
