import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import net from 'node:net';
import { resolveVitePort, resolveViteBackendPort } from './shared/devPorts.js';

// Bun's Node compatibility layer does not currently expose destroySoon() on
// sockets. Vite's proxy calls it after proxied responses, so polyfill it to
// keep `bun run electron-dev` from crashing during startup/proxy requests.
if (typeof net.Socket?.prototype?.destroySoon !== 'function') {
  net.Socket.prototype.destroySoon = function destroySoon() {
    this.end();
    this.destroy();
  };
}

// Vite only hands VITE_-prefixed env vars to the renderer. Fill
// VITE_SERVER_PORT from PORT before loadEnv runs (this file is evaluated
// during loadConfigFromFile, which resolveConfig awaits before loadEnv), so
// every browser client of this dev server resolves the backend the proxy
// targets. Side-by-side instances depend on it: PORT=4001 alone must reach
// the phone and the plain-browser tab, not just Electron.
if (!process.env.VITE_SERVER_PORT) {
  process.env.VITE_SERVER_PORT = String(resolveViteBackendPort(process.env));
}

export default defineConfig({
  plugins: [react()],
  base: './',
  optimizeDeps: {
    entries: ['index.html'],
  },
  build: {
    outDir: 'dist',
  },
  worker: {
    format: 'es'
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      'shared': path.resolve(__dirname, 'shared')
    }
  },
  server: {
    host: true,
    // strictPort: a clash must fail loudly. Vite's auto-increment would move
    // this instance to the next port while Electron's wait script and dev URL
    // still point at 5174, silently loading the other instance's app.
    port: resolveVitePort(process.env),
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${resolveViteBackendPort(process.env)}`,
        changeOrigin: true,
        secure: false,
      },
      '/socket.io': {
        target: `http://127.0.0.1:${resolveViteBackendPort(process.env)}`,
        changeOrigin: true,
        ws: true,
        secure: false,
      },
      '/media': {
        target: `http://127.0.0.1:${resolveViteBackendPort(process.env)}`,
        changeOrigin: true,
        secure: false,
      },
    },
  },
});
