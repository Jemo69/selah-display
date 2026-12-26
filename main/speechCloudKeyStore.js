/**
 * main/speechCloudKeyStore.js — secure storage for the cloud speech API key.
 *
 * Follows the existing keytar-first, encrypted-file-fallback pattern in
 * main/secureTokenStore.js and main/providerCredentials.js:
 *   - keytar is the primary store (service `LyricDisplaySpeechCloudKeys`,
 *     one account per provider: `openai` / `openrouter`);
 *   - when keytar is unavailable, an AES-256-GCM ciphertext is written under
 *     a 0600 config directory with a separate 0600 random key file;
 *   - the renderer only ever learns `{ configured: boolean }` — no key text
 *     crosses IPC, localStorage, or the logs.
 *
 * Every method takes a provider (default `openai`). Keys are scoped by
 * account and by separate encrypted files, so saving a Gemini/OpenRouter key
 * can never overwrite an OpenAI key. Only those two providers are enabled.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import createMainLogger from './logger.js';

const log = createMainLogger('SpeechCloudKeyStore');

const SERVICE_NAME = 'LyricDisplaySpeechCloudKeys';
const DEFAULT_PROVIDER = 'openai';
const SUPPORTED_PROVIDERS = Object.freeze(['openai', 'openrouter']);

function assertProvider(provider) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw Object.assign(
      new Error('Only openai and openrouter cloud keys are supported.'),
      { code: 'cloud-provider-not-supported' }
    );
  }
}

/**
 * Provider-scoped fallback paths. `openai` keeps the original file names so
 * an existing saved key survives this change; every other provider gets its
 * own ciphertext and its own random 0600 key.
 */
function fallbackPaths(baseDir, provider) {
  if (provider === 'openai') {
    return {
      secretPath: path.join(baseDir, 'speech-cloud-key.json'),
      keyPath: path.join(baseDir, 'speech-cloud-key.key'),
      markerPath: path.join(baseDir, 'speech-cloud-key.source.json'),
    };
  }
  return {
    secretPath: path.join(baseDir, `speech-cloud-key-${provider}.json`),
    keyPath: path.join(baseDir, `speech-cloud-key-${provider}.key`),
    markerPath: path.join(baseDir, `speech-cloud-key-${provider}.source.json`),
  };
}

function resolveConfigDir() {
  const home = typeof os.homedir === 'function' ? os.homedir() : (process.env.HOME || process.cwd());
  if (process.env.CONFIG_PATH) return process.env.CONFIG_PATH;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Selah', 'speech-cloud');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Selah', 'speech-cloud');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'lyricdisplay', 'speech-cloud');
}

/**
 * @param {object} [options]
 * @param {object|null} [options.keytar] inject a keytar-shaped object; pass
 *   `null` to force the encrypted fallback in tests. `undefined` loads keytar
 *   lazily in production.
 * @param {string} [options.configDir] override the fallback directory
 */
export function createSpeechCloudKeyStore({ keytar, configDir } = {}) {
  let keytarModule = keytar; // undefined = not attempted yet, null = unavailable
  const cache = new Map(); // provider -> key | null (absent entry = unknown)

  const baseDir = configDir || resolveConfigDir();

  async function ensureDir() {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        await fs.chmod(baseDir, 0o700);
      } catch {
        // Best-effort on filesystems without chmod.
      }
    }
  }

  async function loadKeytar() {
    if (keytarModule !== undefined) return keytarModule;
    try {
      const mod = await import('keytar');
      keytarModule = mod.default ?? mod;
    } catch (error) {
      keytarModule = null;
      log.warn('Keytar unavailable, using encrypted fallback for cloud key:', error?.code ?? error?.name ?? 'Error');
    }
    return keytarModule;
  }

  async function chmodPrivate(target) {
    if (process.platform === 'win32') return;
    try {
      await fs.chmod(target, 0o600);
    } catch {
      // Best-effort on filesystems without chmod.
    }
  }

  /** Write a 0600 file atomically so a crash cannot leave a truncated secret. */
  async function writePrivateAtomic(target, data) {
    await ensureDir();
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
      await chmodPrivate(tmp);
      await fs.rename(tmp, target);
      await chmodPrivate(target);
    } catch (error) {
      await fs.rm(tmp, { force: true });
      throw error;
    }
  }

  /** Only written when keytar is present but refused a write; see save(). */
  async function markFallbackAuthoritative(paths, provider) {
    await writePrivateAtomic(
      paths.markerPath,
      `${JSON.stringify({ store: 'fallback', provider }, null, 2)}\n`
    );
  }

  async function isFallbackAuthoritative(paths) {
    try {
      const contents = JSON.parse(await fs.readFile(paths.markerPath, 'utf8'));
      return contents?.store === 'fallback';
    } catch {
      return false;
    }
  }

  async function getFallbackKey(paths) {
    await ensureDir();
    try {
      const existing = await fs.readFile(paths.keyPath);
      if (existing?.length === 32) {
        await chmodPrivate(paths.keyPath);
        return existing;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') log.warn('Could not read cloud key encryption key:', error?.code ?? error?.name ?? 'Error');
    }
    const key = crypto.randomBytes(32);
    await writePrivateAtomic(paths.keyPath, key);
    return key;
  }

  async function encrypt(plaintext, paths) {
    const key = await getFallbackKey(paths);
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify({ key: plaintext, updatedAt: Date.now() }), 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }

  async function decrypt(ciphertext, paths) {
    const key = await getFallbackKey(paths);
    const raw = Buffer.from(ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 16));
    decipher.setAuthTag(raw.subarray(16, 32));
    const decrypted = Buffer.concat([decipher.update(raw.subarray(32)), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8'))?.key ?? null;
  }

  async function readEncrypted(paths) {
    try {
      const contents = await fs.readFile(paths.secretPath, 'utf8');
      return JSON.parse(contents)?.ciphertext ?? null;
    } catch (error) {
      if (error.code !== 'ENOENT') log.warn('Could not read cloud key fallback store:', error?.code ?? error?.name ?? 'Error');
      return null;
    }
  }

  async function writeEncrypted(ciphertext, paths) {
    await writePrivateAtomic(paths.secretPath, `${JSON.stringify({ ciphertext }, null, 2)}\n`);
  }

  /** Never returns the key to IPC callers; only the supervisor uses it. */
  async function read(provider = DEFAULT_PROVIDER) {
    assertProvider(provider);
    if (cache.has(provider)) return cache.get(provider);

    const paths = fallbackPaths(baseDir, provider);
    const keytar = await loadKeytar();
    // If keytar refused a write and we fell back to encrypted storage, the
    // fallback is authoritative: a stale old key in keytar must not resurrect.
    if (keytar && !(await isFallbackAuthoritative(paths))) {
      try {
        const raw = await keytar.getPassword(SERVICE_NAME, provider);
        if (raw) {
          cache.set(provider, raw);
          return raw;
        }
      } catch (error) {
        log.warn('Keytar read failed, checking encrypted fallback:', error?.code ?? error?.name ?? 'Error');
      }
    }

    const ciphertext = await readEncrypted(paths);
    if (!ciphertext) {
      cache.set(provider, null);
      return null;
    }
    try {
      const key = await decrypt(ciphertext, paths);
      cache.set(provider, key);
      return key;
    } catch (error) {
      log.warn('Could not decrypt cloud key fallback:', error?.code ?? error?.name ?? 'Error');
      cache.set(provider, null);
      return null;
    }
  }

  return {
    read,

    async has(provider = DEFAULT_PROVIDER) {
      return Boolean(await read(provider));
    },

    async save(key, provider = DEFAULT_PROVIDER) {
      assertProvider(provider);
      if (typeof key !== 'string' || !key.trim()) {
        throw new Error('API key must be a non-empty string');
      }
      const trimmed = key.trim();
      const paths = fallbackPaths(baseDir, provider);

      const keytar = await loadKeytar();
      if (keytar) {
        try {
          await keytar.setPassword(SERVICE_NAME, provider, trimmed);
          // A stale encrypted fallback must never resurrect an old key after
          // the keychain was updated.
          await Promise.all([
            fs.rm(paths.secretPath, { force: true }),
            fs.rm(paths.keyPath, { force: true }),
            fs.rm(paths.markerPath, { force: true }),
          ]);
          cache.set(provider, trimmed);
          return;
        } catch (error) {
          log.warn('Keytar write failed, persisting encrypted fallback:', error?.code ?? error?.name ?? 'Error');
        }
      }
      await writeEncrypted(await encrypt(trimmed, paths), paths);
      // When keytar exists but refused the write, mark the fallback as the
      // authoritative store so cold-start read() does not prefer the old key.
      if (keytar) await markFallbackAuthoritative(paths, provider);
      // In-memory cache follows only a durable write.
      cache.set(provider, trimmed);
    },

    async clear(provider = DEFAULT_PROVIDER) {
      assertProvider(provider);

      const keytar = await loadKeytar();
      let keytarFailure = null;
      if (keytar) {
        try {
          const deleted = await keytar.deletePassword(SERVICE_NAME, provider);
          if (deleted !== true) {
            // keytar returns false when nothing was deleted; verify before
            // claiming the keychain is clear.
            const remaining = await keytar.getPassword(SERVICE_NAME, provider);
            if (remaining) {
              cache.set(provider, remaining);
              keytarFailure = 'still-present';
            }
          }
        } catch (error) {
          keytarFailure = 'error';
          log.warn('Keytar delete failed:', error?.code ?? error?.name ?? 'Error');
        }
      }
      const paths = fallbackPaths(baseDir, provider);
      // Remove the fallback copy too, even when keytar was used, so clearing
      // cannot leave a second valid key behind. Only this provider's files.
      await Promise.all([
        fs.rm(paths.secretPath, { force: true }),
        fs.rm(paths.keyPath, { force: true }),
        fs.rm(paths.markerPath, { force: true }),
      ]);
      if (keytarFailure) {
        // Never cache 'null' for a key that may still be in the keychain.
        if (keytarFailure === 'error') cache.delete(provider);
        throw Object.assign(
          new Error('The saved cloud key could not be deleted from the system keychain.'),
          { code: 'cloud-key-clear-failed' }
        );
      }
      // Cache is updated only once durable storage is actually clear.
      cache.set(provider, null);
    },
  };
}

export const speechCloudKeyStore = createSpeechCloudKeyStore();
