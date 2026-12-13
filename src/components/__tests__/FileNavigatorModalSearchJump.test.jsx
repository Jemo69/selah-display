import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '../toast/ToastProvider';
import FileNavigatorModal from '../FileNavigatorModal';
import { OPEN_FILE_NAVIGATOR_EVENT } from '../../utils/fileNavigatorEvents';

const HIT = {
  kind: 'file',
  filePath: '/lyrics/Amazing Grace.txt',
  rootPath: '/lyrics',
  fileName: 'Amazing Grace.txt',
  fileType: 'txt',
  relativePath: 'Amazing Grace.txt',
  parentPath: '/lyrics',
  size: 512,
  modifiedMs: 1700000000000,
  previewAvailable: true,
  matchedField: 'content',
  matchSnippet: 'That saved a wretch like me',
  matchSnippetHtml: 'That saved a <mark>wretch</mark> like me',
  matchLineIndex: 3,
  matchQuery: 'wretch',
};

const OPEN_RESULT = {
  success: true,
  content: 'Amazing grace how sweet the sound\n\nThat saved a wretch like me',
  fileName: 'Amazing Grace.txt',
  fileType: 'txt',
  filePath: '/lyrics/Amazing Grace.txt',
};

function mockApi(browseItems, searchResults) {
  const api = {
    getState: vi.fn().mockResolvedValue({
      success: true,
      roots: [{ path: '/lyrics', name: 'Lyrics', available: true, indexable: true }],
      recents: [],
      status: { scanning: false, indexedFiles: 1 },
      limits: {},
    }),
    browse: vi.fn().mockResolvedValue({
      success: true,
      directoryPath: '/lyrics',
      parentPath: null,
      rootPath: '/lyrics',
      items: browseItems,
    }),
    search: vi.fn().mockResolvedValue({ success: true, results: searchResults }),
    preview: vi.fn().mockResolvedValue({ success: true, available: true, content: 'Amazing grace', truncated: false }),
    open: vi.fn().mockResolvedValue(OPEN_RESULT),
    onChange: vi.fn(() => () => {}),
  };
  vi.stubGlobal('electronAPI', { fileNavigator: api, loadLyricsFile: vi.fn() });
  return api;
}

const renderModal = () => render(
  <ToastProvider isDark={false}>
    <FileNavigatorModal darkMode={false} />
  </ToastProvider>
);

describe('FileNavigatorModal search hit location', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    try {
      const { default: useLyricsStore } = await import('../../context/LyricsStore.js');
      useLyricsStore.getState().setLyricContentSearchEnabled?.(true);
    } catch { }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('carries the matched line and query into the open payload', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    mockApi([HIT], [HIT]);
    renderModal();

    window.dispatchEvent(new CustomEvent(OPEN_FILE_NAVIGATOR_EVENT, { detail: { onComplete } }));
    await screen.findByRole('option', { name: /Amazing Grace/ });

    await user.type(screen.getByTestId('file-navigator-search'), 'wretch');
    await waitFor(() => {
      expect(window.electronAPI.fileNavigator.search).toHaveBeenCalled();
    });

    await user.click(await screen.findByRole('option', { name: /Amazing Grace/ }));
    await user.click(screen.getByTestId('file-navigator-open'));

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith({
        canceled: false,
        filePath: '/lyrics/Amazing Grace.txt',
        payload: expect.objectContaining({
          content: OPEN_RESULT.content,
          searchJump: { lineIndex: 3, query: 'wretch' },
        }),
      });
    });
  });

  it('leaves browse opens without a jump target', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    mockApi([{ ...HIT, matchLineIndex: null, matchQuery: null, matchedField: null, matchSnippet: '', matchSnippetHtml: '' }], []);
    renderModal();

    window.dispatchEvent(new CustomEvent(OPEN_FILE_NAVIGATOR_EVENT, { detail: { onComplete } }));
    await user.click(await screen.findByRole('option', { name: /Amazing Grace/ }));
    await user.click(screen.getByTestId('file-navigator-open'));

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    const call = onComplete.mock.calls[0][0];
    expect(call.payload).not.toHaveProperty('searchJump');
  });
});
