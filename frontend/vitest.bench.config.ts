import { defineConfig } from 'vitest/config';

// Plain node benchmarks for pure code (layout, culling); no Angular, no DOM.
// Vitest 5 benchmarks are tests that use the `bench` fixture, so the files are collected as tests.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.bench.ts'],
    passWithNoTests: true,
  },
});
