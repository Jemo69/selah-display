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

const sendError = (res, error) => {
  const message = error?.message || 'MCP extension request failed';
  // Only a missing extension is a 404; "command not found" and similar
  // upstream failures are bad requests.
  const status = message === 'MCP extension not found' ? 404 : 400;
  return res.status(status).json({ success: false, error: message });
};

export function createMcpExtensionRouter() {
  const router = express.Router();

  router.get('/', requirePermission('settings:read'), (req, res) => {
    res.json({ success: true, ...listMcpExtensions() });
  });

  router.put('/settings', requirePermission('admin:full'), async (req, res) => {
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

  router.post('/', requirePermission('admin:full'), async (req, res) => {
    // Managing extensions is token-authorized, but a stdio install is code
    // execution as the user: even a remote admin cannot do that, only a
    // human at the machine. Remote admins may install HTTP servers.
    if (req.body?.transport === 'stdio' && !isLoopbackRemoteAddress(req)) {
      return res.status(403).json({
        success: false,
        error: 'Local (stdio) MCP servers can only be installed from this computer',
      });
    }
    try {
      const extension = await installMcpExtension(req.body || {});
      return res.status(201).json({ success: true, extension, ...getExtensionsSettings() });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/:id', requirePermission('admin:full'), async (req, res) => {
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
