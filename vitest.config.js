import { defineConfig, configDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

// shared/** is included because it is real product code, not scaffolding:
// the Bible parsing, alias, and mishearing tables live there and are covered
// by src/speech/__tests__/bookAliases.test.js today. Without this glob a
// test written under shared/bible/__tests__/ would pass by never running,
// which is worse than having no test at all.
const include = [
  'src/**/*.{test,spec}.{js,jsx,ts,tsx}',
  'tests/**/*.{test,spec}.{js,jsx,ts,tsx}',
  'shared/**/*.{test,spec}.{js,jsx,ts,tsx}',
];

// These 15 .test.js files on master render React components or use
// window/document or jsdom's Storage prototype. Every other .test.js file runs
// in Node without paying jsdom startup cost; all .jsx tests need jsdom.
const jsdomOnlyTests = [
  'src/__tests__/bibleChapterEditor.test.js',
  'src/__tests__/freeNoteMode.test.js',
  'src/__tests__/outputTemplateSync.test.js',
  'src/__tests__/previewSafety.test.js',
  'src/hooks/__tests__/useAudioCapture.test.js',
  'src/hooks/__tests__/useAudioDevices.test.js',
  'src/hooks/__tests__/usePanicStop.test.js',
  'src/hooks/__tests__/useSpeechRuntime.test.js',
  'src/speech/__tests__/engineTransport.refusal.test.js',
  'src/utils/__tests__/fileNavigatorEvents.test.js',
  'src/utils/__tests__/persistentStorage.test.js',
  'src/utils/__tests__/renderClock.test.js',
  'tests/speech/engineTransport.test.js',
  'tests/speech/invariants.test.js',
  'tests/timerSchedulerCompactTick.test.js',
];

const jsdomInclude = [
  'src/**/*.{test,spec}.jsx',
  'tests/**/*.{test,spec}.jsx',
  'shared/**/*.{test,spec}.jsx',
  ...jsdomOnlyTests,
];

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      'shared': path.resolve(__dirname, 'shared'),
    },
  },
  test: {
    globals: true,
    setupFiles: ['./vitest.setup.js'],
    // Vitest's default per-test budget is 5000ms. This suite renders large
    // component trees in jsdom, and a `screen.getByRole(name)` query costs
    // roughly a millisecond per DOM node (jsdom computes visibility and the
    // accessible name for every candidate). Those queries land at 2-7s
    // measured on a 12-core box, and CI runners have fewer cores, so the
    // default budget leaves the slowest tests with no headroom: whichever one
    // happens to sit nearest the ceiling goes red on a busy machine, and the
    // suite fails intermittently in a different place each run. A failing
    // assertion still fails immediately — this only stops the deadline from
    // firing on a test that was going to pass.
    testTimeout: 30000,
    // Keep `include` inside each project rather than at root so `extends: true`
    // does not concatenate root globs into the jsdom project.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include,
          exclude: [...configDefaults.exclude, ...jsdomInclude],
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: jsdomInclude,
        },
      },
    ],
  },
});
