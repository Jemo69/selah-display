#!/usr/bin/env node
/**
 * Run only the tests affected by this branch's changes.
 *
 * Diffs the working copy against the merge base with `master` using jj (this
 * repo never runs git), keeps the source files the change actually touches,
 * and hands them to `vitest related`, which resolves the import graph to the
 * test files that import them. A full `bun run test` takes about 2 minutes;
 * this runs the affected files only.
 *
 * Known limit: tests that read files with fs rather than importing them are
 * outside the import graph. When in doubt, run the full suite.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only directories the vitest suite can cover: the include globs are
// src/tests/shared, and tests also import product code from server, main and
// speech-engine. Changes elsewhere (docs, workflows, mobile) run nothing.
const CODE_DIR = /^(src|tests|shared|server|main|speech-engine)\//;
const CODE_FILE = /\.(js|jsx|ts|tsx|mjs|cjs)$/;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jj = (...args) =>
  execFileSync('jj', args, { cwd: repoRoot, encoding: 'utf8' }).trim();

// Merge base: the newest commit reachable from both the working copy and
// master. Diffing from master directly would show master's own newer commits
// as reversals of this branch.
const base = jj(
  'log',
  '-r',
  'heads(::@ & ::master)',
  '--no-graph',
  '-T',
  'commit_id',
).split('\n')[0];
if (!base) {
  console.error('test:changed: no merge base with master found (run inside the repo).');
  process.exit(2);
}

const changed = jj('diff', '--name-only', '--from', base, '--to', '@')
  .split('\n')
  .filter(Boolean);

if (changed.length === 0) {
  console.log('No changes against master. Run `bun run test` for the full suite.');
  process.exit(0);
}

const relevant = changed.filter((f) => CODE_DIR.test(f) && CODE_FILE.test(f));
if (relevant.length === 0) {
  console.log(
    `Changed ${changed.length} file(s), none of them test-relevant code. Nothing to run.`,
  );
  process.exit(0);
}

console.log('Changed source files:');
for (const f of relevant) console.log(`  ${f}`);
console.log('Running related tests...');

const vitest = path.join(repoRoot, 'node_modules', '.bin', 'vitest');
const result = spawnSync(vitest, ['related', '--run', ...relevant], {
  cwd: repoRoot,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
