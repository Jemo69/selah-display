import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/index.css', 'utf8');

// Keyboard focus must stay visible, and reduced-motion users get
// neutralized motion.
describe('index.css accessibility baseline', () => {
  it('does not remove focus-visible outlines', () => {
    const matches = [...css.matchAll(/^\s*:focus-visible\s*\{([^}]*)\}/gm)];
    expect(matches.length, 'expected a :focus-visible rule').toBeGreaterThan(0);
    // The baseline ring must exist with a visible width and not be erased...
    const baseline = matches.find((m) => /outline\s*:\s*\d+px\s+solid/.test(m[1]));
    expect(baseline, 'a :focus-visible baseline with a visible outline').toBeTruthy();
    // ...and no :focus-visible or pointer :focus reset may kill it.
    expect(css).not.toMatch(/^\s*:focus-visible\s*\{[^}]*outline\s*:\s*none/m);
    expect(css).not.toMatch(/^\s*:focus\s*\{[^}]*outline\s*:\s*none/m);
    // The ring color token must clear non-text contrast.
    expect(css).toMatch(/--focus-ring\s*:/);
    expect(css).toMatch(/hsl\(var\(--focus-ring\)\)/);
  });

  it('neutralizes motion for prefers-reduced-motion', () => {
    const block = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/);
    expect(block, 'expected a prefers-reduced-motion block').toBeTruthy();
    expect(block[1]).toMatch(/animation-duration\s*:\s*0\.01ms\s*!important/);
    expect(block[1]).toMatch(/animation-iteration-count\s*:\s*1/);
    expect(block[1]).toMatch(/transition-duration\s*:\s*0\.01ms\s*!important/);
  });
});
