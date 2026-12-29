// HTTP-level tests for REST ETag/304 revalidation and optional bible catalog skip.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import router from '../server/api.js';
import {
  addSetlistFilesInternal,
  clearSetlistInternal,
  controlScheduleInternal,
  loadScheduleInternal,
  updateAppConfigInternal,
} from '../server/events.js';
import {
  addBible,
  getActiveBibleId,
  removeBible,
  setActiveBible,
} from '../server/bibleManager.js';

let server;
let baseUrl;

const request = async (path, headers = {}) => {
  const res = await fetch(`${baseUrl}/api/v1${path}`, { headers });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    cacheControl: res.headers.get('cache-control'),
    text,
    json: text ? JSON.parse(text) : null,
  };
};

const makeBible = (id, name, text) => ({
  id,
  name,
  books: [{
    number: 43,
    name: 'John',
    chapters: [{ number: 3, verses: [{ number: 16, text }] }],
  }],
});

const initialActiveBibleId = getActiveBibleId();

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = {
      clientType: 'mobile',
      deviceId: 'test-device',
      sessionId: 'test-session',
      permissions: ['lyrics:read', 'setlist:read', 'setlist:write', 'settings:read', 'settings:write'],
    };
    next();
  });
  app.use('/api/v1', router);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  clearSetlistInternal();
  addSetlistFilesInternal([{ name: 'Grace.txt', content: 'Amazing grace', fileType: 'txt' }], {
    clientType: 'desktop',
    deviceId: 'test',
    sessionId: 'test',
  });
  addBible(makeBible('etag-kjv', 'KJV', 'For God so loved the world with grace'));
  setActiveBible('etag-kjv');
});

afterEach(() => {
  try { controlScheduleInternal('stop'); } catch {}
  try { removeBible('etag-kjv'); } catch {}
  try { removeBible('etag-niv'); } catch {}
  if (initialActiveBibleId && getActiveBibleId() !== initialActiveBibleId) {
    try { setActiveBible(initialActiveBibleId); } catch {}
  }
});

describe('REST ETag/304 revalidation', () => {
  it('revalidates GET /state/light to 304 even when timestamp advances', async () => {
    const first = await request('/state/light');
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\/"/);
    expect(first.cacheControl).toBe('no-cache');

    await new Promise((r) => setTimeout(r, 15));
    const second = await request('/state/light', { 'If-None-Match': first.etag });
    expect(second.status).toBe(304);
    expect(second.text).toBe('');
  });

  it('supports both If-None-Match 304 and ?since= JSON unchanged on GET /sync', async () => {
    const first = await request('/sync');
    expect(first.status).toBe(200);
    expect(first.json.changed).toBe(true);
    expect(first.etag).toBe(`W/"${first.json.fingerprint}"`);

    const unchangedJson = await request(`/sync?since=${encodeURIComponent(first.json.fingerprint)}`);
    expect(unchangedJson.status).toBe(200);
    expect(unchangedJson.json.changed).toBe(false);

    const notModified = await request(`/sync?since=${encodeURIComponent(first.json.fingerprint)}`, {
      'If-None-Match': first.etag,
    });
    expect(notModified.status).toBe(304);
    expect(notModified.text).toBe('');
  });

  it('revalidates GET /setlist and rotates ETag after mutation', async () => {
    const first = await request('/setlist');
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\/"/);

    const repeat = await request('/setlist', { 'If-None-Match': first.etag });
    expect(repeat.status).toBe(304);
    expect(repeat.text).toBe('');

    addSetlistFilesInternal([{ name: 'Victory.txt', content: 'Victory in Jesus', fileType: 'txt' }], {
      clientType: 'desktop',
      deviceId: 'test',
      sessionId: 'test',
    });
    const updated = await request('/setlist', { 'If-None-Match': first.etag });
    expect(updated.status).toBe(200);
    expect(updated.etag).not.toBe(first.etag);
  });

  it('revalidates GET /bible/list and rotates ETag after adding a bible', async () => {
    const first = await request('/bible/list');
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\/"/);

    const repeat = await request('/bible/list', { 'If-None-Match': first.etag });
    expect(repeat.status).toBe(304);

    addBible(makeBible('etag-niv', 'NIV', 'God loved the world'));
    const updated = await request('/bible/list', { 'If-None-Match': first.etag });
    expect(updated.status).toBe(200);
    expect(updated.etag).not.toBe(first.etag);
  });

  it('revalidates GET /config and rotates ETag after config update', async () => {
    const first = await request('/config');
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\/"/);

    const repeat = await request('/config', { 'If-None-Match': first.etag });
    expect(repeat.status).toBe(304);

    updateAppConfigInternal({ interface: { darkMode: !first.json.config.interface.darkMode } }, { source: 'test' });
    const updated = await request('/config', { 'If-None-Match': first.etag });
    expect(updated.status).toBe(200);
    expect(updated.etag).not.toBe(first.etag);
  });

  it('returns 304 for paused schedule and no-store 200 while running', async () => {
    loadScheduleInternal({
      name: 'Sunday',
      plannedStartEpochMs: Date.now(),
      items: [{ id: 's1', name: 'Worship', minutes: 10, timed: true }],
    });
    const idle = await request('/schedule');
    expect(idle.status).toBe(200);
    expect(idle.etag).toMatch(/^W\/"/);

    const repeat = await request('/schedule', { 'If-None-Match': idle.etag });
    expect(repeat.status).toBe(304);

    controlScheduleInternal('start');
    const running = await request('/schedule', { 'If-None-Match': idle.etag });
    expect(running.status).toBe(200);
    expect(running.cacheControl).toBe('no-store');
  });

  it('omits bibles list on GET /bible/search when includeBibles=false', async () => {
    const withBibles = await request('/bible/search?q=grace');
    expect(withBibles.status).toBe(200);
    expect(Array.isArray(withBibles.json.bibles)).toBe(true);

    const withoutBibles = await request('/bible/search?q=grace&includeBibles=false');
    expect(withoutBibles.status).toBe(200);
    expect(withoutBibles.json).not.toHaveProperty('bibles');
  });
});
