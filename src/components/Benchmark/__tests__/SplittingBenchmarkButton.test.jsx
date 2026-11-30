import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SplittingBenchmarkButton from '../SplittingBenchmarkButton';

const mocks = vi.hoisted(() => ({
  ensureBiblesLoaded: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../../context/BibleStore', () => ({
  default: (selector) => selector({
    bibles: {},
    bibleMetadata: {},
    ensureBiblesLoaded: mocks.ensureBiblesLoaded,
    activeBibleId: null,
    defaultBibleId: null,
    settings: { splitMethod: 'reader-pauses' },
  }),
}));

describe('SplittingBenchmarkButton', () => {
  it('stays out of the way until asked, then opens its own module', async () => {
    render(<SplittingBenchmarkButton darkMode={false} />);

    expect(screen.queryByTestId('splitting-benchmark-modal')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Benchmark split methods' }));
    const dialog = await screen.findByRole('dialog');
    // Portalled above the preferences ModalProvider stack (z-1300+).
    expect(dialog.className).toContain('z-[2000]');
    expect(screen.getByRole('button', { name: 'Close (Esc)' })).toBeTruthy();
    expect(screen.getByText('Splitter benchmark')).toBeTruthy();
    expect(screen.getByTestId('splitting-benchmark-run')).toBeTruthy();
    // No numbers before a run — the honest default is "nothing measured".
    expect(screen.queryByText('Reader pauses (fits screen) (new)')).toBeNull();
  });

  it('measures the sample and shows the method that is in use', async () => {
    render(<SplittingBenchmarkButton darkMode={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Benchmark split methods' }));
    fireEvent.click(await screen.findByTestId('splitting-benchmark-run'));

    await waitFor(() => {
      expect(screen.getByText('Reader pauses (fits screen) (new)')).toBeTruthy();
    }, { timeout: 25000 });

    expect(screen.getAllByText('In use').length).toBeGreaterThan(0);
    expect(screen.getByText(/measured now/)).toBeTruthy();
  }, 30000);

  it('closes on Escape without closing the dialog behind it', async () => {
    const outerEscape = vi.fn();
    window.addEventListener('keydown', outerEscape);
    render(<SplittingBenchmarkButton darkMode={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Benchmark split methods' }));
    await screen.findByRole('dialog');

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(outerEscape).not.toHaveBeenCalled();
    window.removeEventListener('keydown', outerEscape);
  });
});
