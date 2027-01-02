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

const FOLDER = {
  kind: 'folder',
  filePath: '/lyrics/Sub',
  rootPath: '/lyrics',
  fileName: 'Sub',
  fileType: 'txt',
  relativePath: 'Sub',
  parentPath: '/lyrics',
};

describe('FileNavigatorModal search hit location', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { default: useLyricsStore } = await import('../../context/LyricsStore.js');
    useLyricsStore.getState().setLyricContentSearchEnabled(true);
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
    expect(call.payload).not.toHaveProperty('fromSearch');
  });

  // Round 7 cleared the selection when a query is typed: without it, a browse
  // row picked before typing stays selected and Open fires it tagged
  // fromSearch, staging it instead of adding it to the setlist.
  it('drops a browse selection when a query is typed so Open cannot fire it', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    mockApi([HIT], [HIT]);
    renderModal();

    window.dispatchEvent(new CustomEvent(OPEN_FILE_NAVIGATOR_EVENT, { detail: { onComplete } }));
    await screen.findByRole('option', { name: /Amazing Grace/ });

    const openButton = () => screen.getByTestId('file-navigator-open');

    await user.click(await screen.findByRole('option', { name: /Amazing Grace/ }));
    expect(openButton().disabled).toBe(false);

    await user.type(screen.getByTestId('file-navigator-search'), 'grace');
    await waitFor(() => {
      expect(window.electronAPI.fileNavigator.search).toHaveBeenCalled();
    });

    expect(openButton().disabled).toBe(true);
    await user.keyboard('{Enter}');
    expect(onComplete).not.toHaveBeenCalled();

    // Clearing the query returns to browse with no selection either.
    await user.clear(screen.getByTestId('file-navigator-search'));
    expect(openButton().disabled).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();
  });

  // The preview request fires 200ms after the click. Navigating away must
  // cancel it, or the pane repaints with a file nothing is selected on.
  it('never paints a preview that resolves after its selection was dropped', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    const api = mockApi([HIT, FOLDER], [HIT]);
    let resolvePreview;
    api.preview = vi.fn(() => new Promise((resolve) => { resolvePreview = resolve; }));
    renderModal();

    window.dispatchEvent(new CustomEvent(OPEN_FILE_NAVIGATOR_EVENT, { detail: { onComplete } }));
    await screen.findByRole('option', { name: /Amazing Grace/ });

    await user.click(await screen.findByRole('option', { name: /Amazing Grace/ }));
    await waitFor(() => {
      expect(api.preview).toHaveBeenCalledTimes(1);
    });

    await user.click(await screen.findByRole('option', { name: /Sub/ }));

    resolvePreview({ success: true, available: true, content: 'STALE PREVIEW TEXT' });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.queryByText('STALE PREVIEW TEXT')).toBeNull();
  });

  it('marks a search open that matched no line so it still opens on the control panel', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    const noLine = {
      ...HIT,
      matchLineIndex: null,
      matchQuery: null,
      matchedField: null,
      matchSnippet: '',
      matchSnippetHtml: '',
    };
    mockApi([noLine], [noLine]);
    renderModal();

    window.dispatchEvent(new CustomEvent(OPEN_FILE_NAVIGATOR_EVENT, { detail: { onComplete } }));
    await screen.findByRole('option', { name: /Amazing Grace/ });

    await user.type(screen.getByTestId('file-navigator-search'), 'grace');
    await waitFor(() => {
      expect(window.electronAPI.fileNavigator.search).toHaveBeenCalled();
    });

    await user.click(await screen.findByRole('option', { name: /Amazing Grace/ }));
    await user.click(screen.getByTestId('file-navigator-open'));

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    const call = onComplete.mock.calls[0][0];
    expect(call.payload.fromSearch).toBe(true);
    expect(call.payload).not.toHaveProperty('searchJump');
  });
});
