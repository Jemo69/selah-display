// server/mcpExtensionRoutes.js
// Control-panel API for the temporary MCP extension host. Mounted behind the
// normal /api/v1 authentication in server/index.js; this router owns the
// finer permissions because reading is not the same as spawning a process.
import express from 'express';
import { isLoopbackRemoteAddress } from './mcpCore.js';
import {
  getExtensionsSettings,
  installMcpExtension,
  listMcpExtensions,
  removeMcpExtension,
  setExtensionsEnabled,
} from './mcpExtensionHost.js';

const requirePermission = (permission) => (req, res, next) => {
  const permissions = req.user?.permissions || [];
  if (permissions.includes(permission) || permissions.includes('admin:full')) return next();
  return res.status(403).json({ success: false, error: 'Insufficient permissions' });
};

// Even an admin JWT does not get to spawn local processes from another
// machine. This matches the loopback-only rule on the MCP meta-tools.
const requireLoopback = (req, res, next) => (
  isLoopbackRemoteAddress(req)
    ? next()
    : res.status(403).json({ success: false, error: 'MCP extension changes are only allowed from this computer' })
);

const sendError = (res, error) => {
  const message = error?.message || 'MCP extension request failed';
  const status = /not found/i.test(message) ? 404 : 400;
  return res.status(status).json({ success: false, error: message });
};

export function createMcpExtensionRouter() {
  const router = express.Router();

  router.get('/', requirePermission('settings:read'), (req, res) => {
    res.json({ success: true, ...listMcpExtensions() });
  });

  router.put('/settings', requirePermission('admin:full'), requireLoopback, async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'enabled boolean is required' });
    }
    try {
      const settings = await setExtensionsEnabled(req.body.enabled);
      return res.json({ success: true, ...settings });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/', requirePermission('admin:full'), requireLoopback, async (req, res) => {
    try {
      const extension = await installMcpExtension(req.body || {});
      return res.status(201).json({ success: true, extension, ...getExtensionsSettings() });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/:id', requirePermission('admin:full'), requireLoopback, async (req, res) => {
    try {
      const removed = await removeMcpExtension(req.params.id);
      return res.json({ success: true, ...removed });
    } catch (error) {
      return sendError(res, error);
    }
  });

  return router;
}

export default createMcpExtensionRouter;
