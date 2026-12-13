import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.vitest.js'],
    exclude: ['test-e2e/**', 'node_modules/**'],
    testTimeout: 45000,
    hookTimeout: 30000,
    fileParallelism: false
  }
});
