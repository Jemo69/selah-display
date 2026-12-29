// @vitest-environment node
//
// Real socket.io server/client coverage for the connect-state and wire-byte
// reductions: one currentState per connection, metadata-only setlists for
// non-desktop clients, and single-field appConfigUpdate payloads.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { Server } from 'socket.io';
import { io as createClient } from 'socket.io-client';
import registerSocketEvents, {
  addSetlistFilesInternal,
  clearSetlistInternal,
  removeSetlistFileInternal,
  updateAppConfigInternal,
} from '../server/events.js';

const ALL_PERMISSIONS = [
  'lyrics:read', 'lyrics:write', 'lyrics:draft',
  'setlist:read', 'setlist:write', 'setlist:delete',
  'output:control',
  'settings:read', 'settings:write',
  'admin:full',
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSongs(count = 20) {
  const verse = [
    'Amazing grace, how sweet the sound',
    'That saved a wretch like me',
    'I once was lost, but now am found',
    'Was blind, but now I see',
    '',
    'Twas grace that taught my heart to fear',
    'And grace my fears relieved',
    'How precious did that grace appear',
    'The hour I first believed',
  ].join('\n');
  return Array.from({ length: count }, (_, i) => ({
    name: `Song ${String(i + 1).padStart(2, '0')} - Worship Set.txt`,
    content: `${verse}\n\n${verse}\n\n${verse}\n\n${verse}`,
    fileType: 'txt',
    lastModified: 1700000000000 + i * 1000,
  }));
}

let httpServer;
let io;
let port;
const openClients = new Set();

async function connectAs(clientType) {
  const socket = createClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    auth: { clientType },
    reconnection: false,
  });
  openClients.add(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function recordEvents(socket, eventName) {
  const received = [];
  socket.on(eventName, (payload) => received.push(payload));
  return received;
}

function emitAndWait(socket, event, payload, responseEvent = 'currentState') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${responseEvent} triggered by ${event}`)), 3000);
    socket.once(responseEvent, (state) => {
      clearTimeout(timer);
      resolve(state);
    });
    socket.emit(event, payload);
  });
}

function expectMetadataOnly(entries) {
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry).toHaveProperty('displayName');
    expect(entry).toHaveProperty('originalName');
    expect(entry).not.toHaveProperty('content');
  }
}

beforeAll(async () => {
  httpServer = http.createServer((_req, res) => res.end());
  io = new Server(httpServer, { cors: { origin: true } });
  io.use((socket, next) => {
    const clientType = socket.handshake.auth?.clientType || 'mobile';
    socket.userData = {
      clientType,
      deviceId: `test-${clientType}`,
      sessionId: `session-${clientType}`,
      permissions: ALL_PERMISSIONS,
      connectedAt: Date.now(),
    };
    next();
  });
  registerSocketEvents(io, { hasPermission: () => true });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
  clearSetlistInternal();
  addSetlistFilesInternal(makeSongs(20), { clientType: 'desktop', deviceId: 'seed', sessionId: 'seed' });
});

afterEach(async () => {
  const sockets = [...openClients];
  openClients.clear();
  for (const socket of sockets) {
    if (socket.connected) socket.disconnect();
  }
  await wait(20);
});

afterAll(async () => {
  if (io) await new Promise((resolve) => io.close(resolve));
  if (httpServer?.listening) await new Promise((resolve) => httpServer.close(resolve));
});

describe('connect-state bursts and setlist wire bytes', () => {
  it('mobile light connect sends currentState once with light:true and no song content', async () => {
    const socket = await connectAs('mobile');
    const states = recordEvents(socket, 'currentState');
    socket.emit('clientConnect', { type: 'mobile', light: true });
    await wait(220);

    expect(states).toHaveLength(1);
    expect(states[0].light).toBe(true);
    expect(states[0].setlist).toBeDefined();
    expectMetadataOnly(states[0].setlist);
    expect(states[0].setlistFiles).toBeUndefined();
  });

  it.each(['output1', 'stage'])('%s connect sends currentState once with metadata-only setlistSummary', async (clientType) => {
    const socket = await connectAs(clientType);
    const states = recordEvents(socket, 'currentState');
    socket.emit('clientConnect', { type: clientType });
    await wait(220);

    expect(states).toHaveLength(1);
    expect(states[0].setlistFiles).toBeUndefined();
    expect(states[0].setlistSummary).toBeDefined();
    expectMetadataOnly(states[0].setlistSummary);
  });

  it('desktop connect sends currentState once with full setlistFiles', async () => {
    const socket = await connectAs('desktop');
    const states = recordEvents(socket, 'currentState');
    socket.emit('clientConnect', { type: 'desktop' });
    await wait(220);

    expect(states).toHaveLength(1);
    expect(states[0].setlistFiles).toHaveLength(20);
    for (const file of states[0].setlistFiles) {
      expect(typeof file.content).toBe('string');
      expect(file.content.length).toBeGreaterThan(500);
    }
  });

  it('fallback sends one summary to a client that never calls clientConnect', async () => {
    const socket = await connectAs('stage');
    const states = recordEvents(socket, 'currentState');
    await wait(220);

    expect(states).toHaveLength(1);
    expect(states[0].setlistFiles).toBeUndefined();
    expectMetadataOnly(states[0].setlistSummary);
  });

  it('requestSetlist still grants full setlistFiles to an explicit requester', async () => {
    const socket = await connectAs('mobile');
    const setlists = recordEvents(socket, 'setlistUpdate');

    const granted = await emitAndWait(socket, 'requestSetlist', undefined, 'setlistUpdate');
    expect(setlists).toHaveLength(1);
    expect(setlists[0]).toHaveLength(20);
    expect(typeof setlists[0][0].content).toBe('string');

    const state = await emitAndWait(socket, 'requestCurrentState');
    expect(state.setlistFiles).toHaveLength(20);
    expect(typeof state.setlistFiles[0].content).toBe('string');
    expect(granted).toBeDefined();
  });

  it('broadcastSetlistUpdate sends metadata-only summary to non-desktop sockets unless full setlist granted', async () => {
    const desktop = await connectAs('desktop');
    const stage = await connectAs('stage');
    const mobileGranted = await connectAs('mobile');
    const desktopUpdates = recordEvents(desktop, 'setlistUpdate');
    const stageUpdates = recordEvents(stage, 'setlistUpdate');
    const mobileUpdates = recordEvents(mobileGranted, 'setlistUpdate');

    await emitAndWait(mobileGranted, 'requestSetlist', undefined, 'setlistUpdate');
    desktopUpdates.length = 0;
    stageUpdates.length = 0;
    mobileUpdates.length = 0;

    const [added] = addSetlistFilesInternal(makeSongs(1).map((song, i) => ({
      ...song,
      name: `Broadcast Song ${i + 1}.txt`,
    })), { clientType: 'desktop', deviceId: 'test', sessionId: 'test' });
    await wait(100);

    expect(desktopUpdates).toHaveLength(1);
    expect(desktopUpdates[0]).toHaveLength(21);
    expect(typeof desktopUpdates[0].find((f) => f.id === added.id)?.content).toBe('string');
    expect(stageUpdates).toHaveLength(1);
    expect(stageUpdates[0]).toHaveLength(21);
    expectMetadataOnly(stageUpdates[0]);
    expect(mobileUpdates).toHaveLength(1);
    expect(mobileUpdates[0]).toHaveLength(21);
    expect(typeof mobileUpdates[0].find((f) => f.id === added.id)?.content).toBe('string');
    removeSetlistFileInternal(added.id);
    await wait(50);
  });
});

describe('appConfigUpdate payload shape', () => {
  it('requestAppConfig emits patch only and does not duplicate config', async () => {
    const socket = await connectAs('desktop');
    const updates = recordEvents(socket, 'appConfigUpdate');
    socket.emit('requestAppConfig');
    await wait(100);

    expect(updates).toHaveLength(1);
    expect(updates[0].patch).toBeDefined();
    expect(updates[0].source).toBe('sync');
    expect(updates[0]).not.toHaveProperty('config');
  });

  it('updateAppConfigInternal emits patch only but still returns full config', async () => {
    const socket = await connectAs('desktop');
    const updates = recordEvents(socket, 'appConfigUpdate');

    const result = updateAppConfigInternal(
      { interface: { darkMode: true } },
      { source: 'test-update' }
    );
    await wait(100);

    expect(updates).toHaveLength(1);
    expect(updates[0].patch).toEqual({ interface: { darkMode: true } });
    expect(updates[0].source).toBe('test-update');
    expect(updates[0]).not.toHaveProperty('config');

    expect(result.config).toBeDefined();
    expect(result.config.interface.darkMode).toBe(true);
    expect(result.updatedSections).toEqual(['interface']);
    expect(result.patch).toEqual({ interface: { darkMode: true } });
    expect(typeof result.updatedAt).toBe('number');
  });
});
