// Zero-dependency HTTP response compression for LAN/Tailscale wire-bytes reduction.
import { createBrotliCompress, createGzip, createDeflate, constants } from 'node:zlib';
import path from 'node:path';

const UNCOMPRESSIBLE_TYPE = /^(?:image\/|video\/|audio\/|font\/(?:woff2|woff)|application\/(?:zip|gzip|octet-stream|pdf|wasm|mp4|webm|ogg))/i;

const encoders = [
  ['br', () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })],
  ['gzip', () => createGzip({ level: 6 })],
  ['deflate', () => createDeflate()],
];

const chooseEncoding = (header = '') => {
  const qualities = new Map();
  for (const part of String(header).split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name?.trim()) continue;
    const qParam = params.find((p) => p.trim().startsWith('q='));
    const q = qParam ? Number.parseFloat(qParam.trim().slice(2)) : 1;
    if (!Number.isFinite(q) || q <= 0) continue;
    qualities.set(name.trim(), Math.max(qualities.get(name.trim()) || 0, q));
  }
  let best = null;
  for (const [name, create] of encoders) {
    const q = qualities.get(name) || 0;
    if (q > 0 && (!best || q > best.q)) best = { name, create, q };
  }
  return best;
};

const appendVary = (res) => {
  const existing = res.getHeader('Vary');
  const values = String(Array.isArray(existing) ? existing.join(',') : existing || '')
    .split(',').map((v) => v.trim()).filter(Boolean);
  if (!values.some((v) => v.toLowerCase() === 'accept-encoding')) {
    res.setHeader('Vary', [...values, 'Accept-Encoding'].join(', '));
  }
};

const isUncompressible = (type) => {
  const mime = String(type || '').split(';')[0].trim().toLowerCase();
  return mime === 'text/event-stream' || UNCOMPRESSIBLE_TYPE.test(mime);
};

const compress = (body, create) => new Promise((resolve, reject) => {
  const stream = create();
  const out = [];
  stream.on('data', (chunk) => out.push(chunk));
  stream.on('end', () => resolve(Buffer.concat(out)));
  stream.on('error', reject);
  stream.end(body);
});

export const createHttpCompression = ({ threshold = 512 } = {}) => (req, res, next) => {
  if (req.method === 'HEAD' || req.path.startsWith('/media') || req.path.startsWith('/api/logs/stream')) {
    return next();
  }
  appendVary(res);
  const encoding = chooseEncoding(req.headers['accept-encoding']);
  if (!encoding) return next();

  const origWrite = res.write;
  const origEnd = res.end;
  const origFlushHeaders = res.flushHeaders;
  let chunks = [];
  let size = 0;
  let passthrough = res.headersSent;

  const skip = () => res.headersSent || res.statusCode === 204 || res.statusCode === 304 ||
    Boolean(res.getHeader('Content-Encoding')) || isUncompressible(res.getHeader('Content-Type'));

  const toBuffer = (chunk, encodingArg) => Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk, typeof encodingArg === 'string' ? encodingArg : undefined);

  const flushRaw = () => {
    for (const chunk of chunks) origWrite.call(res, chunk);
    chunks = [];
    size = 0;
  };

  const switchToPassthrough = () => {
    if (passthrough) return;
    passthrough = true;
    flushRaw();
    res.write = origWrite;
    res.end = origEnd;
    res.flushHeaders = origFlushHeaders;
  };

  res.flushHeaders = function (...args) {
    switchToPassthrough();
    return origFlushHeaders.apply(this, args);
  };

  res.write = function (chunk, ...args) {
    if (passthrough || skip()) {
      switchToPassthrough();
      return origWrite.apply(this, [chunk, ...args]);
    }
    if (chunk) {
      const buf = toBuffer(chunk, args[0]);
      chunks.push(buf);
      size += buf.length;
    }
    return true;
  };

  res.end = function (chunk, ...args) {
    if (typeof chunk === 'function') args.unshift(chunk), chunk = undefined;
    const callback = args.find((a) => typeof a === 'function');
    if (passthrough || skip()) {
      switchToPassthrough();
      flushRaw();
      return origEnd.call(this, chunk, callback);
    }
    if (chunk) {
      const buf = toBuffer(chunk, args[0]);
      chunks.push(buf);
      size += buf.length;
    }
    const body = Buffer.concat(chunks, size);
    chunks = [];
    if (size < threshold) return origEnd.call(this, body, callback);
    compress(body, encoding.create).then(
      (compressed) => {
        if (res.destroyed || res.writableEnded) return;
        if (compressed.length >= body.length) {
          origEnd.call(this, body, callback);
          return;
        }
        res.setHeader('Content-Encoding', encoding.name);
        res.setHeader('Content-Length', compressed.length);
        origEnd.call(this, compressed, callback);
      },
      () => {
        if (!res.destroyed && !res.writableEnded) origEnd.call(this, body, callback);
      },
    );
    return res;
  };

  next();
};

export const staticCacheHeaders = (res, filePath) => {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache');
  } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
};

export const SOCKET_IO_COMPRESSION_OPTIONS = {
  perMessageDeflate: { threshold: 512 },
  httpCompression: { threshold: 512 },
};
