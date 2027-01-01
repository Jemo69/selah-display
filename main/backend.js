import path from 'path';
import { fork, spawnSync } from 'child_process';
import { resolveProductionPath } from './paths.js';
import { backendBaseUrl } from './utils.js';
import { app } from 'electron';
import createMainLogger from './logger.js';
import { handleUpdateRequest } from './updaterBridge.js';

const log = createMainLogger('Backend');

let backendProcess = null;

async function waitForBackendHealth(maxAttempts = 60, intervalMs = 500) {
  let attempts = 0;

  while (attempts < maxAttempts) {
    try {
      const response = await fetch(`${backendBaseUrl()}/api/health/ready`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });

      if (response.ok) {
        const data = await response.json();
        if (data.status === 'ready' && data.serverListening) {
          log.info(`Backend health check passed after ${attempts + 1} attempts`);
          return true;
        }
      }
    } catch (error) {
      log.info(`Health check attempt ${attempts + 1}/${maxAttempts}: ${error.message}`);
    }

    attempts++;
    const jitter = Math.random() * 200;
    await new Promise(resolve => setTimeout(resolve, intervalMs + jitter));
  }

  log.warn(`Backend health check failed after ${maxAttempts} attempts`);
  return false;
}

export function startBackend() {
  return new Promise((resolve, reject) => {
    const serverPath = resolveProductionPath('server', 'index.js');
    const backendDataDir = path.join(app.getPath('userData'), 'backend');

    backendProcess = fork(serverPath, app.isPackaged ? ['--serve-static'] : [], {
      cwd: path.dirname(serverPath),
      env: {
        ...process.env,
        NODE_ENV: app.isPackaged ? 'production' : 'development',
        SELAH_BACKEND_IPC: '1',
        SELAH_DATA_DIR: backendDataDir,
        // One log set for the whole app: main/logger.js and
        // main/diagnosticsLog.js write here, and the server's logger and
        // /api/logs endpoints read the same directory. An externally set
        // LD_LOG_DIR wins (resolved so main and the forked server — whose
        // cwd differs — agree on a relative path), matching main/logger.js.
        LD_LOG_DIR: path.resolve(process.env.LD_LOG_DIR || app.getPath('logs')),
      },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });

    let isResolved = false;

    // Resolve as soon as the backend proves healthy via the /api/health/ready
    // endpoint. Safe to call repeatedly; only the first successful call resolves.
    const tryResolve = async () => {
      if (isResolved) return;
      const isHealthy = await waitForBackendHealth(5, 200);
      if (isHealthy) {
        log.info('Backend startup completed successfully');
        isResolved = true;
        clearTimeout(fatalTimer);
        clearInterval(pollTimer);
        resolve();
      }
    };

    backendProcess.on('error', (err) => {
      log.error('Backend process error:', err);
      if (!isResolved) {
        isResolved = true;
        clearTimeout(fatalTimer);
        clearInterval(pollTimer);
        reject(err);
      }
    });

    backendProcess.on('exit', (code, signal) => {
      log.info(`Backend process exited with code ${code}, signal: ${signal}`);
      if (!isResolved && code !== 0) {
        isResolved = true;
        clearTimeout(fatalTimer);
        clearInterval(pollTimer);
        reject(new Error(`Backend process exited with code ${code}`));
      }
    });

    backendProcess.on('message', async (msg) => {
      if (msg?.selah === 'update-request') {
        handleUpdateRequest(msg.action, msg.payload)
          .then((result) => {
            try { backendProcess?.send({ selah: 'update-reply', id: msg.id, ok: true, result }); } catch { }
          })
          .catch((error) => {
            try { backendProcess?.send({ selah: 'update-reply', id: msg.id, ok: false, error: error?.message || String(error) }); } catch { }
          });
        return;
      }
      if (msg?.status === 'error' && msg?.error === 'EADDRINUSE' && !isResolved) {
        log.error(`Backend failed: Port ${msg.port} is already in use`);
        isResolved = true;
        clearTimeout(fatalTimer);
        clearInterval(pollTimer);
        // Carry the port so the startup dialog can name it and suggest a free one.
        reject(new Error(`PORT_IN_USE:${msg.port}`));
        return;
      }

      if (msg?.status === 'ready' && !isResolved) {
        log.info('Backend reported ready, verifying health...');
        await tryResolve();
      }
    });

    // Continuous health polling. This tolerates backends that take a long time
    // to bind on first run (e.g. antivirus scanning native modules, slow secret
    // store reads) instead of failing after a short fixed window.
    const pollTimer = setInterval(async () => {
      if (isResolved) {
        clearInterval(pollTimer);
        return;
      }
      await tryResolve();
    }, 1000);

    // Only give up after a generous budget. Most slow starts recover well
    // before this, and the frontend socket will reconnect once the backend is up.
    const fatalTimer = setTimeout(() => {
      if (!isResolved) {
        log.error('Backend failed to become ready within timeout');
        isResolved = true;
        clearInterval(pollTimer);
        reject(new Error('Backend startup timeout'));
      }
    }, 180000);
  });
}

export function stopBackend() {
  if (backendProcess) {
    log.info('Stopping backend process...');
    const processRef = backendProcess;
    backendProcess = null;
    try {
      if (process.platform === 'win32') {
        // A plain SIGKILL only ends the backend itself; MCP extension
        // grandchildren would survive. taskkill /T ends the whole tree.
        log.info('Killing backend process tree on Windows');
        const result = spawnSync('taskkill', ['/pid', String(processRef.pid), '/T', '/F'], { windowsHide: true });
        if ((result.error || result.status !== 0)
          && processRef.exitCode === null && processRef.signalCode === null) {
          try { processRef.kill('SIGKILL'); } catch { /* already gone */ }
        }
      } else {
        processRef.kill('SIGTERM');

        // The backend's own shutdown budget is 3s (server/index.js); give it
        // room to flush session state and stop MCP extension children before
        // forcing the kill.
        const forceKill = setTimeout(() => {
          // child.killed turns true when SIGTERM is sent, not when the
          // process exits, so it cannot decide whether a force kill is
          // still needed.
          if (processRef && processRef.exitCode === null && processRef.signalCode === null) {
            log.info('Force killing backend process');
            processRef.kill('SIGKILL');
          }
        }, 4000);
        forceKill.unref?.();
        processRef.once('exit', () => clearTimeout(forceKill));
      }
    } catch (error) {
      log.error('Error stopping backend:', error);
      try {
        if (processRef && processRef.exitCode === null && processRef.signalCode === null) {
          processRef.kill('SIGKILL');
        }
      } catch (killError) {
        log.error('Error force killing backend:', killError);
      }
    }
  }
}