import { defineConfig } from 'vitest/config';

// Plain node benchmarks for pure code (layout, culling); no Angular, no DOM.
// Vitest 5 benchmarks are tests that use the `bench` fixture, so the files are collected as tests.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.bench.ts'],
    passWithNoTests: true,
    // The benchmarks print their result tables from passing tests.
    silent: false,
    benchmark: {
      // Calls across modules go through the module runner's export getters. That overhead is
      // part of every sample, so the timings are an upper bound of the bundled code's; the
      // warning about it would only repeat this for every benchmark.
      suppressExportGetterWarnings: true,
    },
  },
});
