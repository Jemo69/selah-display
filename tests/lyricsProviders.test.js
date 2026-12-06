import { describe, expect, it, vi } from 'vitest';

// The lyrics.ovh adapter reads the app version at import time. Electron's real
// module is unavailable under jsdom, so stub only the API surface it reads.
vi.mock('electron', () => ({ app: { getVersion: () => 'test' } }));

import * as lrclib from '../main/lyricsProviders/providers/lrclib.js';
import * as lyricsOvh from '../main/lyricsProviders/providers/lyricsOvh.js';

const jsonResponse = (body, ok = true, status = 200) => ({
  ok,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

describe('lyrics provider adapters', () => {
  it('exposes a thin provider definition', () => {
    expect(lrclib.definition).toMatchObject({
      id: 'lrclib',
      requiresKey: false,
    });
    expect(typeof lrclib.search).toBe('function');
  });

  it('normalizes LRCLIB tracks into the shared result shape', async () => {
    const result = await lrclib.search('amazing grace', {
      limit: 5,
      fetchImpl: async () => jsonResponse([
        {
          id: 7,
          trackName: 'Amazing Grace',
          artistName: 'John Newton',
          albumName: 'Hymns',
          duration: 65,
        },
        { id: 8, trackName: 'Second', artistName: 'Someone' },
        { id: 9, trackName: 'Third', artistName: 'Someone' },
      ]),
    });

    expect(result.errors).toEqual([]);
    expect(result.results).toHaveLength(3);
    expect(result.results[0]).toMatchObject({
      provider: 'lrclib',
      title: 'Amazing Grace',
      artist: 'John Newton',
      album: 'Hymns',
      snippet: 'Hymns • 1:05',
    });
  });

  it('caps results at the requested limit', async () => {
    const result = await lrclib.search('x', {
      limit: 1,
      fetchImpl: async () => jsonResponse([
        { id: 1, trackName: 'One', artistName: 'A' },
        { id: 2, trackName: 'Two', artistName: 'B' },
      ]),
    });
    expect(result.results).toHaveLength(1);
  });

  it('surfaces a non-OK response as an error instead of empty success', async () => {
    const result = await lrclib.search('x', {
      fetchImpl: async () => jsonResponse({}, false, 503),
    });
    expect(result.results).toEqual([]);
    expect(result.errors[0]).toMatch(/503/);
  });

  it('returns no results for a blank query without calling the network', async () => {
    let called = false;
    const result = await lrclib.search('   ', {
      fetchImpl: async () => { called = true; return jsonResponse([]); },
    });
    expect(result).toEqual({ results: [], errors: [] });
    expect(called).toBe(false);
  });

  it('lyricsOvh sends the requested title to its suggestions endpoint', async () => {
    let requestedUrl = '';
    const result = await lyricsOvh.search('Amazing Grace', {
      limit: 3,
      fetchImpl: async (url) => {
        requestedUrl = String(url);
        return jsonResponse({ data: [{ id: 1, title: 'Amazing Grace', artist: { name: 'John Newton' } }] });
      },
    });
    expect(requestedUrl).toContain('Amazing%20Grace');
    expect(result.errors).toEqual([]);
    expect(result.results[0]).toMatchObject({ provider: 'lyricsOvh', title: 'Amazing Grace' });
  });
});
