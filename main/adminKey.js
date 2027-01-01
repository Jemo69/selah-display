// main/adminKey.js
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { app } from 'electron';
import { getDefaultConfigDir, decryptJson, usesHeadlessDevSecrets } from '../server/secretManager.js';
import createMainLogger from './logger.js';

const log = createMainLogger('AdminKey');

const keytar = !app.isPackaged && usesHeadlessDevSecrets()
  ? null
  : (await import('keytar').catch(() => null))?.default;

const SERVICE_NAME = 'Selah';
const ACCOUNT_NAME = 'server-secrets';
const ENC_FILE_NAME = 'secrets.json';
const KEY_FILE_NAME = 'secrets.key';
const LOG_PREFIX = '[adminKey]';
const adminKeyEvents = new EventEmitter();
const ADMIN_KEY_AVAILABLE_EVENT = 'available';
let lastEmittedAdminKey = null;


let cachedAdminKey = null;


function emitAdminKeyAvailable(adminKey) {
  lastEmittedAdminKey = adminKey;
  adminKeyEvents.emit(ADMIN_KEY_AVAILABLE_EVENT, adminKey);
}

export function onAdminKeyAvailable(listener) {
  adminKeyEvents.on(ADMIN_KEY_AVAILABLE_EVENT, listener);
  return () => adminKeyEvents.off(ADMIN_KEY_AVAILABLE_EVENT, listener);
}

function resolveBackupPaths() {
  const configDir = process.env.CONFIG_PATH || getDefaultConfigDir();
  return {
    configDir,
    secretsPath: path.join(configDir, ENC_FILE_NAME),
    keyPath: path.join(configDir, KEY_FILE_NAME)
  };
}

function describePath(filePath) {
  if (!fs.existsSync(filePath)) {
    return `${filePath} (missing)`;
  }
  try {
    const stats = fs.statSync(filePath);
    const mode = (stats.mode & 0o777).toString(8).padStart(3, '0');
    const sizeInfo = typeof stats.size === 'number' ? `, size ${stats.size} bytes` : '';
    return `${filePath} (mode ${mode}${sizeInfo})`;
  } catch (error) {
    return `${filePath} (stat failed: ${error.message})`;
  }
}

function readAdminKeyFromBackup(paths) {
  const { secretsPath, keyPath } = paths;

  if (!fs.existsSync(secretsPath) || !fs.existsSync(keyPath)) {
    log.warn(`Encrypted backup missing: ${describePath(secretsPath)}; key: ${describePath(keyPath)}`);
    return null;
  }

  log.info(`Using encrypted backup ${describePath(secretsPath)}; key ${describePath(keyPath)}`);

  try {
    const wrapped = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    const key = fs.readFileSync(keyPath);
    const decrypted = decryptJson(wrapped, key);
    const adminKey = decrypted?.ADMIN_ACCESS_KEY;
    if (!adminKey) {
      log.warn('Backup payload missing ADMIN_ACCESS_KEY');
      return null;
    }
    log.info('Admin key loaded from encrypted backup');
    return adminKey;
  } catch (error) {
    log.error('Failed to load admin key from encrypted backup:', error.message);
    return null;
  }
}

function parseKeytarPayload(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.ADMIN_ACCESS_KEY || null;
  } catch (error) {
    log.warn('Keytar payload parse failed:', error.message);
    return null;
  }
}

async function loadAdminKey() {
  const paths = resolveBackupPaths();
  log.info(`Config dir resolved to ${paths.configDir}`);

  try {
    if (keytar) {
      try {
        const raw = await keytar.getPassword(SERVICE_NAME, ACCOUNT_NAME);
        const adminKey = parseKeytarPayload(raw);
        if (adminKey) {
          log.info('Admin key loaded from keytar');
          return adminKey;
        }
        log.warn('Keytar data unavailable or incomplete; refreshing encrypted backup');
      } catch (error) {
        log.warn(`Keytar read failed (${error.message}); attempting encrypted backup`);
      }
    } else {
      log.warn('Keytar not available in main process; relying on encrypted backup');
    }

    const fallbackKey = readAdminKeyFromBackup(paths);
    if (!fallbackKey) {
      log.warn('Admin key backup unavailable or unreadable');
    }
    return fallbackKey;
  } catch (error) {
    log.error('Unexpected error while loading admin key:', error);
    return null;
  }
}

export async function getAdminKey() {
  if (cachedAdminKey) {
    return cachedAdminKey;
  }

  cachedAdminKey = await loadAdminKey();
  if (cachedAdminKey) {
    log.info('Admin key loaded and cached successfully');
    if (cachedAdminKey && cachedAdminKey !== lastEmittedAdminKey) {
      emitAdminKeyAvailable(cachedAdminKey);
    }
  } else {
    log.warn('Failed to load admin key');
  }
  return cachedAdminKey;
}

export function clearAdminKeyCache() {
  cachedAdminKey = null;
  lastEmittedAdminKey = null;
}

export async function getAdminKeyWithRetry(maxRetries = 5, delay = 1000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const key = await getAdminKey();
    if (key) {
      return key;
    }

    if (attempt < maxRetries) {
      log.info(`Admin key not available, retry ${attempt}/${maxRetries} in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  log.error(`Failed to get admin key after ${maxRetries} attempts`);
  return null;
}
