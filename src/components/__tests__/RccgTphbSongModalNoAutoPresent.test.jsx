import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RccgTphbSongModal from '../RccgTphbSongModal.jsx';
import useRccgTphbStore from '../../context/RccgTphbStore';
import useLyricsStore from '../../context/LyricsStore';

vi.mock('../modal/ModalProvider', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

describe('RccgTphbSongModal search selection loads without auto-presenting', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      lyrics: [],
      selectedLine: null,
      rawLyricsContent: '',
    });
    useRccgTphbStore.setState({
      apiKey: 'test-key',
      baseUrl: 'https://api.example.com',
      isConnected: true,
    });
  });

  it('imports the clicked song and closes without selecting or emitting a line', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/api/songs?')) {
        return {
          ok: true,
          json: async () => ({
            songs: [{ id: 'song-1', title: 'Amazing Grace', line_count: 2 }],
            total: 1,
          }),
        };
      }
      if (String(url).includes('/api/songs/song-1')) {
        return {
          ok: true,
          json: async () => ({
            id: 'song-1',
            title: 'Amazing Grace',
            lyrics: 'Amazing grace\nHow sweet the sound',
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock;

    const onImportLyrics = vi.fn(async () => true);
    const onClose = vi.fn();
    const selectLine = vi.fn();
    const emitLineUpdate = vi.fn();

    render(
      <RccgTphbSongModal
        isOpen={true}
        onClose={onClose}
        darkMode={false}
        onImportLyrics={onImportLyrics}
        emitSetlistAdd={vi.fn()}
        selectLine={selectLine}
        emitLineUpdate={emitLineUpdate}
        isDesktopApp={true}
      />,
    );

    const searchInput = screen.getByPlaceholderText('Search songs by title or lyrics...');
    fireEvent.change(searchInput, { target: { value: 'Amazing' } });

    const songButton = await screen.findByText('Amazing Grace');
    await act(async () => {
      fireEvent.click(songButton);
    });

    await waitFor(() => expect(onImportLyrics).toHaveBeenCalledTimes(1));
    expect(onImportLyrics.mock.calls[0][0]).toMatchObject({
      providerId: 'rccgtphb',
      lyric: { title: 'Amazing Grace', content: 'Amazing grace\nHow sweet the sound' },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    await new Promise((r) => setTimeout(r, 80));
    expect(selectLine).not.toHaveBeenCalled();
    expect(emitLineUpdate).not.toHaveBeenCalled();
    expect(useLyricsStore.getState().selectedLine).toBeNull();
  });
});
