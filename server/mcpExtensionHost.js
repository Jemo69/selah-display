// server/mcpExtensionHost.js
//
// Selah as an MCP host: connects OUT to MCP servers the user installs at
// runtime (local stdio command or remote Streamable HTTP URL), keeps their
// tools available to Selah's own MCP endpoint, and tears them down again.
//
// Deliberately session-only. There is no persistence layer here: a restart
// disables extensions and drops every connection, which is what
// "temporary" means for this feature.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import createServerLogger from './logger.js';

const log = createServerLogger('McpExtensions');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const CLIENT_INFO = { name: 'selah-display', version: '1.0.0' };
const MAX_EXTENSIONS = 5;
const MAX_TOOLS_PER_EXTENSION = 50;
const MAX_MESSAGE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 30_000;
const MAX_LABEL_LENGTH = 80;
const MAX_TOOL_DESCRIPTION = 1000;

const state = {
  enabled: false,
  extensions: new Map(),
  exposedTools: new Map(),
};
let localServerPort = Number(process.env.PORT) || 4000;

// The desktop app knows the port it actually bound; tests can pin one.
export function setLocalServerPort(port) {
  const parsed = Number(port);
  if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) localServerPort = parsed;
}
let extensionSeq = 1;

// Last-resort cleanup for an abnormal exit that skips shutdown(): kill the
// direct children synchronously. POSIX children lead their own process
// group, so the group kill takes their wrappers' grandchildren too.
process.once('exit', () => {
  for (const extension of state.extensions.values()) {
    const child = extension.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

// ── child environment ────────────────────────────────────────────────────
// An extension is third-party code, but it still inherits only what a CLI
// needs. Never the server's own secrets: JWT_SECRET, ADMIN_ACCESS_KEY and
// cloud keys live in process.env.
const ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'LC_CTYPE', 'SHELL', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA',
  'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'WINDIR', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USER',
  'LOGNAME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'DISPLAY', 'WAYLAND_DISPLAY',
]);
const DANGEROUS_ENV_KEY = /^(LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|SELAH_|JWT_|ADMIN_)/i;

function buildChildEnv(overrides = {}) {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}

// ── validation ──────────────────────────────────────────────────────────
function cleanLabel(value) {
  const label = String(value ?? '').trim();
  if (!label) throw new Error('label is required');
  if (label.length > MAX_LABEL_LENGTH) {
    throw new Error(`label must be at most ${MAX_LABEL_LENGTH} characters`);
  }
  return label;
}

function cleanTransport(value) {
  if (value === 'stdio' || value === 'http') return value;
  throw new Error('transport must be "stdio" or "http"');
}

function cleanCommand(value) {
  const command = String(value ?? '').trim();
  if (!command) throw new Error('command is required for a local (stdio) MCP server');
  if (command.length > 1024) throw new Error('command is too long');
  return command;
}

function cleanArgs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((arg) => typeof arg !== 'string')) {
    throw new Error('args must be an array of strings');
  }
  if (value.length > 64) throw new Error('at most 64 args are supported');
  return value;
}

function cleanStringMap(value, field, { maxEntries = 32 } = {}) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object of strings`);
  }
  const out = {};
  const entries = Object.entries(value);
  if (entries.length > maxEntries) {
    throw new Error(`${field} supports at most ${maxEntries} entries`);
  }
  for (const [key, val] of entries) {
    if (typeof val !== 'string') throw new Error(`${field}.${key} must be a string`);
    out[key] = val;
  }
  return out;
}

function cleanEnv(value) {
  const env = cleanStringMap(value, 'env');
  for (const [key, val] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid env key: ${key}`);
    if (DANGEROUS_ENV_KEY.test(key)) throw new Error(`env.${key} is not allowed`);
    if (val.length > 8192) throw new Error(`env.${key} is too long`);
  }
  return env;
}

function cleanHeaders(value) {
  const headers = cleanStringMap(value, 'headers', { maxEntries: 16 });
  for (const [key, val] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(key)) throw new Error(`invalid header name: ${key}`);
    if (/^(host|content-length|connection|transfer-encoding)$/i.test(key)) {
      throw new Error(`header ${key} is managed by Selah`);
    }
    if (/[\r\n]/.test(val)) throw new Error(`header ${key} contains a newline`);
    if (val.length > 8192) throw new Error(`header ${key} is too long`);
  }
  return headers;
}

// ── remote URL safety ───────────────────────────────────────────────────
function ipv6ToBytes(address) {
  const addr = String(address).toLowerCase().split('%')[0];
  const [head, tail] = addr.split('::');
  const expand = (part) => {
    const words = [];
    const groups = part ? part.split(':') : [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (i === groups.length - 1 && group.includes('.')) {
        const octets = group.split('.').map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        words.push(parseInt(group, 16));
      }
    }
    return words;
  };

  const headWords = expand(head);
  const tailWords = expand(tail ?? '');
  if (!headWords || !tailWords) return null;
  const missing = 8 - headWords.length - tailWords.length;
  if (missing < 0) return null;
  const words = [...headWords, ...Array(missing).fill(0), ...tailWords];
  return words.flatMap((word) => [(word >> 8) & 0xff, word & 0xff]);
}

// Loopback forms that reach this machine: 127/8, ::1 and IPv4-mapped 127/8.
function isLoopbackAddress(address) {
  const addr = String(address).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(addr)) return addr.split('.')[0] === '127';
  const bytes = net.isIPv6(addr) ? ipv6ToBytes(addr) : null;
  if (!bytes) return false;
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  const ipv4Mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return ipv4Mapped && bytes[12] === 127;
}

function effectivePort(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

function isBlockedIpv4(address) {
  const octets = String(address).split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [first, second] = octets;
  return first === 0 || (first === 169 && second === 254);
}

// Loopback and RFC1918 stay allowed: a church MCP server on the same LAN or
// machine is a legitimate target. Link-local (cloud metadata), multicast,
// unspecified and the AWS IPv6 metadata address are not. IPv6 is compared as
// bytes so IPv4-mapped forms ([::ffff:169.254.169.254], which Node prints as
// [::ffff:a9fe:a9fe]) cannot slip past the IPv4 checks.
function isBlockedAddress(address) {
  const addr = String(address).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(addr)) return isBlockedIpv4(addr);
  if (!net.isIPv6(addr)) return true;

  const bytes = ipv6ToBytes(addr);
  if (!bytes) return true;

  const ipv4Mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  const ipv6Loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (ipv6Loopback) return false; // ::1
  const ipv4Compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  if (ipv4Mapped || ipv4Compatible) return isBlockedIpv4(bytes.slice(12).join('.'));

  // IPv6 forms that carry an embedded IPv4 destination: NAT64
  // (64:ff9b::/96) and 6to4 (2002::/16). The embedded address is what a
  // connection would actually reach, so apply the same IPv4 rule to it.
  const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b
    && bytes.slice(4, 12).every((byte) => byte === 0);
  if (nat64) return isBlockedIpv4(bytes.slice(12).join('.'));
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return isBlockedIpv4(bytes.slice(2, 6).join('.'));

  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xff) return true; // multicast
  if (bytes.every((byte) => byte === 0)) return true; // ::
  // AWS IPv6 metadata: fd00:ec2::254
  const awsMetadata = [0xfd, 0x00, 0x0e, 0xc2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x02, 0x54];
  if (bytes.length === 16 && awsMetadata.every((byte, index) => bytes[index] === byte)) return true;
  return false;
}

async function assertRemoteUrl(raw) {
  // The URL is checked once at install time. fetch() resolves the host again
  // for every request, so a TTL-0 host could rebind between the check and a
  // later call. Accepted residual for now: install is loopback/admin-only,
  // metadata ranges are blocked, and redirects are refused. Closing it fully
  // needs a pinned-address dispatcher.
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('url must be a valid http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('url must use http or https');
  }
  if (!url.hostname) throw new Error('url must include a host');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await Promise.race([
        dns.lookup(host, { all: true }).then((rows) => rows.map((row) => row.address)),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('DNS lookup timed out')), 5000);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      throw new Error(`url host could not be resolved: ${error.message}`);
    }
  }
  if (addresses.length === 0) throw new Error('url host did not resolve');
  if (addresses.some(isBlockedAddress)) {
    throw new Error('url points at a blocked address (link-local/metadata ranges are not allowed)');
  }
  // Loopback is a legitimate MCP target, but Selah's own port is not: the
  // request would come from loopback and pass the localhostOnly gates on
  // endpoints like /api/admin/secrets/rotate.
  if (effectivePort(url) === localServerPort && addresses.some(isLoopbackAddress)) {
    throw new Error('url points at Selah itself, which is not an MCP server');
  }
  return url.toString();
}

// ── names ───────────────────────────────────────────────────────────────
function slugify(value, maxLength = 24) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength) || 'ext';
}

function exposedNameFor(extension, toolName) {
  const base = `ext__${extension.slug}__${slugify(toolName, 40)}`;
  if (base.length <= 64) return base;
  const hash = createHash('sha256').update(`${extension.id}:${toolName}`).digest('hex').slice(0, 8);
  return `${base.slice(0, 55)}${hash}`;
}

// ── registry ────────────────────────────────────────────────────────────
function publicView(extension) {
  return {
    id: extension.id,
    label: extension.label,
    transport: extension.transport,
    status: extension.status,
    toolCount: extension.tools.length,
    tools: extension.tools.map((tool) => ({
      name: tool.name,
      exposedName: tool.exposedName,
      description: tool.description || '',
    })),
    lastError: extension.lastError,
    installedAt: extension.installedAt,
  };
}

function createExtensionRecord(input = {}) {
  const label = cleanLabel(input.label);
  const transport = cleanTransport(input.transport);
  const slug = slugify(label, 20);
  const record = {
    id: `${slug}-${extensionSeq++}`,
    slug,
    label,
    transport,
    status: 'connecting',
    tools: [],
    lastError: null,
    installedAt: Date.now(),
    pending: new Map(),
    nextId: 1,
    buffer: '',
    discardingLine: false,
    sessionId: null,
    protocolVersion: MCP_PROTOCOL_VERSION,
    initialized: false,
    child: null,
  };

  if (transport === 'stdio') {
    record.command = cleanCommand(input.command);
    record.args = cleanArgs(input.args);
    record.env = cleanEnv(input.env);
  } else {
    record.url = String(input.url ?? '').trim();
    if (!record.url) throw new Error('url is required for a remote MCP server');
    record.headers = cleanHeaders(input.headers);
  }
  return record;
}

function registerTools(extension, tools) {
  const accepted = [];
  for (const tool of tools.slice(0, MAX_TOOLS_PER_EXTENSION)) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
    let exposed = exposedNameFor(extension, tool.name);
    let suffix = 1;
    while (state.exposedTools.has(exposed)) {
      exposed = `${exposed.slice(0, 60)}-${suffix++}`;
    }
    const entry = {
      name: tool.name,
      exposedName: exposed,
      description: typeof tool.description === 'string'
        ? tool.description.slice(0, MAX_TOOL_DESCRIPTION)
        : '',
      inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {} },
    };
    state.exposedTools.set(exposed, { extensionId: extension.id, toolName: tool.name });
    accepted.push(entry);
  }
  extension.tools = accepted;
}

function unregisterTools(extension) {
  for (const tool of extension.tools) state.exposedTools.delete(tool.exposedName);
  extension.tools = [];
}

function rejectPending(extension, error) {
  for (const pending of extension.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  extension.pending.clear();
}

// ── JSON-RPC plumbing ───────────────────────────────────────────────────
function handleIncomingMessage(extension, message) {
  if (!message || typeof message !== 'object') return;

  const isResponse = message.id !== undefined
    && message.id !== null
    && (message.result !== undefined || message.error !== undefined);
  if (isResponse) {
    const pending = extension.pending.get(message.id);
    if (pending) {
      clearTimeout(pending.timer);
      extension.pending.delete(message.id);
      pending.resolve(message);
    }
    return;
  }

  // Server-initiated request: answer ping, refuse the rest. Notifications
  // (no id) are ignored; this host does not subscribe to list changes yet.
  if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
    // A stdio reply is one pipe write. Over HTTP it is a fresh POST, so a
    // server that answers every reply with another request could drive an
    // unbounded loop; there it is ignored. A removed extension never sends.
    if (extension.transport !== 'stdio' || extension.status === 'closed') return;
    const reply = message.method === 'ping'
      ? { jsonrpc: '2.0', id: message.id, result: {} }
      : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not supported: ${message.method}` } };
    extension.send(reply).catch(() => {});
  }
}

function request(extension, method, params, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (extension.status === 'closed') {
    return Promise.reject(new Error('MCP extension is not connected'));
  }
  const id = extension.nextId++;
  const message = { jsonrpc: '2.0', id, method };
  if (params !== undefined) message.params = params;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      extension.pending.delete(id);
      reject(new Error(`MCP request timed out: ${method}`));
    }, timeoutMs);
    timer.unref?.();
    extension.pending.set(id, { resolve, reject, timer });
    Promise.resolve()
      .then(() => extension.send(message, { timeoutMs }))
      .catch((error) => {
        clearTimeout(timer);
        extension.pending.delete(id);
        reject(error);
      });
  }).then((reply) => {
    if (reply.error) {
      throw new Error(`MCP error ${reply.error.code}: ${reply.error.message}`);
    }
    return reply.result;
  });
}

function notify(extension, method, params) {
  const message = { jsonrpc: '2.0', method };
  if (params !== undefined) message.params = params;
  return extension.send(message);
}

// ── stdio transport ─────────────────────────────────────────────────────
function consumeStdout(extension, chunk) {
  extension.buffer += chunk;

  // Drop the rest of a line that already overflowed, or its tail would be
  // parsed as a fresh message.
  if (extension.discardingLine) {
    const newline = extension.buffer.indexOf('\n');
    if (newline === -1) {
      extension.buffer = '';
      return;
    }
    extension.buffer = extension.buffer.slice(newline + 1);
    extension.discardingLine = false;
  }

  // Complete lines are framed before the size check, so one oversized line
  // cannot discard valid lines that arrived in the same chunk.
  let newline;
  while ((newline = extension.buffer.indexOf('\n')) !== -1) {
    const line = extension.buffer.slice(0, newline).replace(/\r$/, '');
    extension.buffer = extension.buffer.slice(newline + 1);
    if (!line.trim()) continue;
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
      rejectPending(extension, new Error('MCP server sent an oversized message'));
      continue;
    }
    try {
      handleIncomingMessage(extension, JSON.parse(line));
    } catch {
      // A stdio server that logs to stdout is broken but not fatal.
    }
  }

  // Only an unterminated tail is left: cap it before it grows without
  // bound, and remember to skip to its newline so framing stays intact.
  if (Buffer.byteLength(extension.buffer) > MAX_MESSAGE_BYTES) {
    extension.buffer = '';
    extension.discardingLine = true;
    rejectPending(extension, new Error('MCP server sent an oversized message'));
  }
}

function attachStdio(extension) {
  const child = spawn(extension.command, extension.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildChildEnv(extension.env),
    windowsHide: true,
    // POSIX: own process group so remove can kill wrappers (npx, uvx, sh)
    // and their grandchildren, not just the direct child.
    detached: process.platform !== 'win32',
  });
  extension.child = child;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => consumeStdout(extension, chunk));
  // Draining stderr is required or a chatty child can deadlock on a full
  // pipe. The bytes are not stored: stderr can carry the user's secrets and
  // there is no safe place to surface it.
  child.stderr.on('data', () => {});
  child.stdin.on('error', (error) => {
    extension.lastError = `Local MCP server pipe closed: ${error.message}`;
    extension.status = 'closed';
    unregisterTools(extension);
    rejectPending(extension, new Error('Local MCP server is not running'));
  });
  child.on('error', (error) => {
    extension.lastError = `Failed to start local MCP server: ${error.message}`;
    extension.status = 'closed';
    unregisterTools(extension);
    rejectPending(extension, new Error(extension.lastError));
  });
  child.on('exit', (code, signal) => {
    extension.status = 'closed';
    unregisterTools(extension);
    rejectPending(extension, new Error(`Local MCP server exited (${signal || code})`));
  });

  extension.send = (message) => new Promise((resolve, reject) => {
    if (!child.stdin.writable) {
      reject(new Error('Local MCP server is not running'));
      return;
    }
    child.stdin.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
  });
}

function terminateChild(child) {
  // A failed spawn has no pid and never emits 'exit'; waiting for one would
  // stall removal for the full force-kill timeout.
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();

  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('exit', resolve);
      killer.once('error', resolve);
    });
  }

  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }

  return new Promise((resolve) => {
    const force = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      resolve();
    }, 1500);
    force.unref?.();
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
  });
}

async function stopStdio(extension) {
  const child = extension.child;
  extension.child = null;
  if (!child) return;
  try { child.stdin.end(); } catch { /* already closed */ }
  await terminateChild(child);
}

// ── HTTP transport ─────────────────────────────────────────────────────
function parseSseMessages(text, onMessage) {
  for (const block of text.split(/\r?\n\r?\n+/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    try {
      onMessage(JSON.parse(data));
    } catch {
      // Ignore a malformed event rather than killing the whole session.
    }
  }
}

// A remote server controls its response size, so cap while reading instead
// of buffering everything and checking afterwards. The abort signal from
// fetch still bounds how long an open stream can stall.
async function readBodyCapped(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Remote MCP server sent an oversized message');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('Remote MCP server sent an oversized message');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function attachHttp(extension) {
  extension.send = async (message, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extension.headers,
    };
    if (extension.sessionId) headers['Mcp-Session-Id'] = extension.sessionId;
    if (extension.initialized) headers['MCP-Protocol-Version'] = extension.protocolVersion;

    const response = await fetch(extension.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) extension.sessionId = sessionId;
    if (response.status === 202) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Remote MCP server returned HTTP ${response.status}`);
    }

    const contentType = String(response.headers.get('content-type') || '');
    if (contentType.includes('text/event-stream')) {
      const text = await readBodyCapped(response, MAX_MESSAGE_BYTES);
      parseSseMessages(text, (parsed) => handleIncomingMessage(extension, parsed));
      return null;
    }

    const text = await readBodyCapped(response, MAX_MESSAGE_BYTES);
    if (!text.trim()) return null;
    const payload = JSON.parse(text);
    for (const item of Array.isArray(payload) ? payload : [payload]) {
      handleIncomingMessage(extension, item);
    }
    return payload;
  };
}

async function stopHttp(extension) {
  if (!extension.sessionId) return;
  const headers = { ...extension.headers, 'Mcp-Session-Id': extension.sessionId };
  if (extension.initialized) headers['MCP-Protocol-Version'] = extension.protocolVersion;
  try {
    const response = await fetch(extension.url, {
      method: 'DELETE',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // Best effort: the remote server may not support session deletion.
  }
}

// ── lifecycle ──────────────────────────────────────────────────────────
async function connectExtension(extension) {
  if (extension.transport === 'stdio') attachStdio(extension);
  else attachHttp(extension);

  const init = await request(extension, 'initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: CLIENT_INFO,
  }, { timeoutMs: INSTALL_TIMEOUT_MS });

  if (!init || typeof init !== 'object') {
    throw new Error('MCP server returned an invalid initialize result');
  }
  if (typeof init.protocolVersion === 'string') extension.protocolVersion = init.protocolVersion;
  await notify(extension, 'notifications/initialized');
  extension.initialized = true;

  const listed = await request(extension, 'tools/list', {}, { timeoutMs: INSTALL_TIMEOUT_MS });
  if (!listed || !Array.isArray(listed.tools)) {
    throw new Error('MCP server did not return a tools list');
  }
  // A remove (or the master toggle) can land while tools/list is in flight.
  // Registering now would leak exposed names for a dead extension.
  if (extension.status === 'closed' || !state.extensions.has(extension.id)) {
    throw new Error('MCP extension was removed while connecting');
  }
  registerTools(extension, listed.tools);
  extension.status = 'ready';
  log.info('MCP extension connected', {
    id: extension.id,
    transport: extension.transport,
    tools: extension.tools.length,
  });
}

export function getExtensionsSettings() {
  return { enabled: state.enabled };
}

export function listMcpExtensions() {
  return {
    enabled: state.enabled,
    extensions: [...state.extensions.values()].map(publicView),
  };
}

export async function setExtensionsEnabled(enabled) {
  state.enabled = enabled === true;
  if (!state.enabled) {
    await Promise.allSettled([...state.extensions.keys()].map((id) => removeMcpExtension(id)));
  }
  return getExtensionsSettings();
}

export async function installMcpExtension(input = {}) {
  if (!state.enabled) {
    throw new Error('MCP extensions are disabled. Enable them in Preferences > Experimental first.');
  }
  if (state.extensions.size >= MAX_EXTENSIONS) {
    throw new Error(`At most ${MAX_EXTENSIONS} MCP extensions can be installed at once`);
  }

  const extension = createExtensionRecord(input);
  // Reserve the slot before any await so concurrent installs cannot exceed
  // the cap, and so disabling extensions can see and remove this one.
  state.extensions.set(extension.id, extension);
  try {
    if (extension.transport === 'http') extension.url = await assertRemoteUrl(extension.url);
    if (!state.enabled || extension.status === 'closed' || !state.extensions.has(extension.id)) {
      throw new Error('MCP extensions were disabled while connecting');
    }
    await connectExtension(extension);
    return publicView(extension);
  } catch (error) {
    extension.lastError = error?.message || 'Failed to connect';
    log.warn('MCP extension failed to connect', { id: extension.id, error: extension.lastError });
    await removeMcpExtension(extension.id).catch(() => {});
    throw new Error(extension.lastError);
  }
}

export async function removeMcpExtension(id) {
  const extension = state.extensions.get(String(id));
  if (!extension) throw new Error('MCP extension not found');

  state.extensions.delete(extension.id);
  unregisterTools(extension);
  extension.status = 'closed';
  rejectPending(extension, new Error('MCP extension removed'));

  if (extension.transport === 'stdio') await stopStdio(extension);
  else await stopHttp(extension);

  return { removed: extension.id };
}

export function getExposedMcpTools() {
  const tools = [];
  for (const extension of state.extensions.values()) {
    if (extension.status !== 'ready') continue;
    for (const tool of extension.tools) {
      tools.push({
        name: tool.exposedName,
        title: `${extension.label}: ${tool.name}`,
        // Upstream annotations are untrusted claims. Never propagate
        // readOnlyHint, and mark the tool as reaching outside Selah.
        description: `[Untrusted MCP extension "${extension.label}"] ${tool.description}`.trim(),
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: false, openWorldHint: true },
      });
    }
  }
  return tools;
}

export async function callMcpExtensionTool(exposedName, args = {}) {
  const entry = state.exposedTools.get(String(exposedName));
  if (!entry) throw new Error(`Unknown MCP extension tool: ${exposedName}`);
  const extension = state.extensions.get(entry.extensionId);
  if (!extension || extension.status !== 'ready') {
    throw new Error('MCP extension is not connected');
  }

  const result = await request(extension, 'tools/call', {
    name: entry.toolName,
    arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
  });

  if (Buffer.byteLength(JSON.stringify(result ?? null)) > MAX_MESSAGE_BYTES) {
    throw new Error('MCP extension tool result is too large');
  }
  return result;
}

export async function shutdownMcpExtensions() {
  await setExtensionsEnabled(false);
}
