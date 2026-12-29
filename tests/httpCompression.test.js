import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createHttpCompression, staticCacheHeaders } from '../server/httpCompression.js';

const LARGE = { lyrics: 'Amazing grace, how sweet the sound '.repeat(300) };
const rawBody = JSON.stringify(LARGE);

const request = (port, { method = 'GET', path: urlPath = '/', headers = {} }) => new Promise((resolve, reject) => {
  const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

let server;
let port;
let distDir;

beforeAll(async () => {
  distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-static-'));
  fs.mkdirSync(path.join(distDir, 'assets'));
  fs.writeFileSync(path.join(distDir, 'assets', 'app-abc123.js'), 'console.log(1);\n');
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html>selah</html>\n');

  const app = express();
  app.use((req, res, next) => { res.setHeader('Vary', 'Origin'); next(); });
  app.use(createHttpCompression());
  app.get('/large', (req, res) => res.json(LARGE));
  app.get('/small', (req, res) => res.json({ ok: true }));
  app.get('/chunked', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.write('{"lyrics":"');
    res.write('a'.repeat(2048));
    res.end('"}');
  });
  app.get('/sse', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.flushHeaders();
    res.write('data: ping\n\n');
    res.end();
  });
  app.get('/not-modified', (req, res) => res.status(304).end());
  app.get('/pre-encoded', (req, res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', 'application/json');
    res.end(gzipSync(Buffer.from(rawBody)));
  });
  app.get('/image', (req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.end(Buffer.alloc(4096, 7));
  });

  app.use(express.static(distDir, { setHeaders: staticCacheHeaders }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(distDir, { recursive: true, force: true });
});

describe('HTTP wire compression', () => {
  it('gzip-compresses large JSON, decodes identically, and preserves Vary', async () => {
    const res = await request(port, { path: '/large', headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers.vary).toContain('Origin');
    expect(res.headers.vary).toContain('Accept-Encoding');
    expect(res.body.length).toBeLessThan(Buffer.byteLength(rawBody));
    expect(Number(res.headers['content-length'])).toBe(res.body.length);
    expect(JSON.parse(gunzipSync(res.body).toString())).toEqual(LARGE);
  });

  it('prefers brotli when br and gzip are both accepted', async () => {
    const res = await request(port, { path: '/large', headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(res.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(res.body).toString()).toBe(rawBody);
  });

  it('buffers res.write chunks before compressing on res.end', async () => {
    const res = await request(port, { path: '/chunked', headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(res.body).toString()).lyrics).toBe('a'.repeat(2048));
  });

  it('skips small bodies below threshold', async () => {
    const res = await request(port, { path: '/small', headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe('{"ok":true}');
  });

  it('skips SSE streams that call flushHeaders', async () => {
    const res = await request(port, { path: '/sse', headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe('data: ping\n\n');
  });

  it('skips HEAD and 304 responses', async () => {
    const head = await request(port, { method: 'HEAD', path: '/large', headers: { 'Accept-Encoding': 'gzip' } });
    expect(head.headers['content-encoding']).toBeUndefined();
    expect(head.body.length).toBe(0);
    const notModified = await request(port, { path: '/not-modified', headers: { 'Accept-Encoding': 'gzip' } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers['content-encoding']).toBeUndefined();
  });

  it('skips already-encoded responses and image/png', async () => {
    const encoded = await request(port, { path: '/pre-encoded', headers: { 'Accept-Encoding': 'br' } });
    expect(encoded.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(encoded.body).toString()).toBe(rawBody);
    const image = await request(port, { path: '/image', headers: { 'Accept-Encoding': 'gzip' } });
    expect(image.headers['content-encoding']).toBeUndefined();
    expect(image.body.length).toBe(4096);
  });

  it('ignores q=0 encodings', async () => {
    const res = await request(port, { path: '/large', headers: { 'Accept-Encoding': 'gzip;q=0, br;q=0' } });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(rawBody);
  });

  it('sets immutable Cache-Control for hashed assets and no-cache for HTML', async () => {
    const asset = await request(port, { path: '/assets/app-abc123.js' });
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const html = await request(port, { path: '/index.html' });
    expect(html.status).toBe(200);
    expect(html.headers['cache-control']).toBe('no-cache');
  });
});
