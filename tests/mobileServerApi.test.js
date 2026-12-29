// HTTP-level coverage for the mobile controller's REST routes against
// server/api.js. Uses a real Express app on an ephemeral port so body parsing,
// status codes, and req.user permission middleware follow production behavior.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import router from '../server/api.js';
import {
  getCurrentLyricsState,
  getOutputSettingsSnapshot,
  toggleIndividualOutputInternal,
} from '../server/events.js';
import {
  addBible,
  getActiveBibleId,
  removeBible,
  setActiveBible,
} from '../server/bibleManager.js';

let server;
let baseUrl;
let currentUser;

const post = async (path, body) => {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? '{}' : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const outputEnabled = (key) =>
  getOutputSettingsSnapshot('all').outputs.find(o => o.key === key)?.enabled;

const displayedLyrics = () => getCurrentLyricsState().lyrics
  .map(line => typeof line === 'string'
    ? line
    : (line.displayText || line.line || line.text || ''))
  .join('\n');

const makeBible = (id, name, verseText) => ({
  id,
  name,
  books: [{
    number: 43,
    name: 'John',
    chapters: [{ number: 3, verses: [{ number: 16, text: verseText }] }],
  }],
});

const initialOutputs = ['output1', 'stream', 'stage'].map(key => [key, outputEnabled(key)]);
const initialActiveBibleId = getActiveBibleId();

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = currentUser;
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
  currentUser = { permissions: ['output:control'] };
});

afterEach(() => {
  for (const [key, enabled] of initialOutputs) {
    toggleIndividualOutputInternal(key, enabled);
  }
  for (const id of ['test-kjv', 'test-niv']) {
    try { removeBible(id); } catch {}
  }
  if (initialActiveBibleId && getActiveBibleId() !== initialActiveBibleId) {
    try { setActiveBible(initialActiveBibleId); } catch {}
  }
});

describe('POST /api/v1/output/individual', () => {
  it.each(['output1', 'stream', 'stage'])('toggles %s and reports the new state', async (output) => {
    const before = outputEnabled(output);
    const enabled = !before;

    const res = await post('/output/individual', { output, enabled });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, output, enabled });
    expect(outputEnabled(output)).toBe(enabled);
  });

  it('rejects missing or non-boolean enabled with 400', async () => {
    const missing = await post('/output/individual', { output: 'output1' });
    expect(missing.status).toBe(400);
    expect(missing.body.success).toBe(false);

    const stringEnabled = await post('/output/individual', { output: 'output1', enabled: 'true' });
    expect(stringEnabled.status).toBe(400);
    expect(stringEnabled.body.success).toBe(false);
  });

  it('rejects invalid output keys and unknown custom outputs with 400', async () => {
    const invalid = await post('/output/individual', { output: 'bogus', enabled: true });
    expect(invalid.status).toBe(400);
    expect(invalid.body.success).toBe(false);
    expect(invalid.body.error).toMatch(/Invalid output key/);

    const unknownCustom = await post('/output/individual', { output: 'custom_missing', enabled: true });
    expect(unknownCustom.status).toBe(400);
    expect(unknownCustom.body.error).toMatch(/Custom output not found/);
  });

  it('rejects a caller lacking output:control with 403', async () => {
    currentUser = { permissions: ['settings:read'] };
    const res = await post('/output/individual', { output: 'output1', enabled: false });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Insufficient permissions' });
  });

  it('allows admin:full callers', async () => {
    currentUser = { permissions: ['admin:full'] };
    const res = await post('/output/individual', { output: 'stage', enabled: !outputEnabled('stage') });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describe('POST /api/v1/bible/select', () => {
  beforeEach(() => {
    addBible(makeBible('test-kjv', 'KJV', 'KJV wording for John 3:16'));
    addBible(makeBible('test-niv', 'NIV', 'NIV wording for John 3:16'));
    setActiveBible('test-kjv');
  });

  it('rejects missing bibleId with 400', async () => {
    const res = await post('/bible/select', {});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'bibleId required' });
  });

  it('rejects unknown bibleId with 404', async () => {
    const res = await post('/bible/select', { bibleId: 'does-not-exist' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Bible not found' });
    expect(getActiveBibleId()).toBe('test-kjv');
  });

  it('switches the active Bible and returns the updated list', async () => {
    const res = await post('/bible/select', { bibleId: 'test-niv' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.activeBibleId).toBe('test-niv');
    expect(res.body.activeBible).toEqual({ id: 'test-niv', name: 'NIV', bookCount: 1 });
    expect(res.body.bibles).toEqual(expect.arrayContaining([
      { id: 'test-kjv', name: 'KJV', bookCount: 1 },
      { id: 'test-niv', name: 'NIV', bookCount: 1 },
    ]));
    expect(getActiveBibleId()).toBe('test-niv');
  });
});

describe('POST /api/v1/bible/reference', () => {
  beforeEach(() => {
    addBible(makeBible('test-kjv', 'KJV', 'KJV wording for John 3:16'));
    addBible(makeBible('test-niv', 'NIV', 'NIV wording for John 3:16'));
    setActiveBible('test-kjv');
  });

  it('preserves explicit text + bible when bible differs from active Bible', async () => {
    const explicitText = 'NIV wording for John 3:16';
    const res = await post('/bible/reference', {
      reference: 'John 3:16',
      text: explicitText,
      bible: 'NIV',
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.bible).toBe('NIV');
    expect(res.body.activeBibleId).toBe('test-kjv');
    expect(displayedLyrics()).toContain(explicitText);
    expect(displayedLyrics()).not.toContain('KJV wording');
  });

  it('resolves from the active Bible when no explicit text is sent', async () => {
    const res = await post('/bible/reference', { reference: 'John 3:16' });

    expect(res.status).toBe(200);
    expect(res.body.bible).toBe('KJV');
    expect(res.body.resolved).toBe(true);
    expect(displayedLyrics()).toContain('KJV wording for John 3:16');
  });
});
