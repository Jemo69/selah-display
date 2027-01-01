import React from 'react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Check, Copy, KeyRound, Plug, RefreshCw, ShieldAlert, Terminal, X } from 'lucide-react';
import useLyricsStore, { defaultMcpSettings } from '../context/LyricsStore';
import { ControlSocketContext } from '../context/ControlSocketProvider';
import useToast from '../hooks/useToast';
import useAuth from '../hooks/useAuth';
import { Input } from '@/components/ui/input';
import { getControlAuthToken } from '../utils/controlAuth';
import { resolveBackendOrigin } from '../utils/network';

const DEFAULT_HTTP_MCP_URL = 'http://127.0.0.1:4000/mcp';
const DEFAULT_STDIO_PATH = 'server/mcp.js';

const readTokenExpiry = (value) => {
  try {
    const [, payload] = value.split('.');
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded));
    return Number.isFinite(decoded.exp) ? new Date(decoded.exp * 1000) : null;
  } catch {
    return null;
  }
};

const normalizeTokenInput = (value) => value.trim().replace(/^Bearer\s+/i, '');

const McpSettingsSection = ({ darkMode }) => {
  const mcpSettings = useLyricsStore((s) => s.mcpSettings) || defaultMcpSettings();
  const setMcpSettings = useLyricsStore((s) => s.setMcpSettings);
  const socketCtx = React.useContext(ControlSocketContext);
  const { showToast } = useToast();
  const { ensureValidToken } = useAuth();

  const enabled = mcpSettings.enabled !== false;
  const allowRemote = mcpSettings.allowRemote === true;

  const [httpUrl, setHttpUrl] = React.useState(() => {
    try {
      const origin = resolveBackendOrigin();
      return origin ? `${origin.replace(/\/+$/, '')}/mcp` : DEFAULT_HTTP_MCP_URL;
    } catch {
      return DEFAULT_HTTP_MCP_URL;
    }
  });
  const [stdioScriptPath, setStdioScriptPath] = React.useState(DEFAULT_STDIO_PATH);
  const [probeState, setProbeState] = React.useState({ status: 'idle', toolsCount: null, error: null });
  const [copiedKey, setCopiedKey] = React.useState(null);
  const [tokenDraft, setTokenDraft] = React.useState('');
  const [tokenState, setTokenState] = React.useState({ status: 'idle', error: null });
  const [tokenRevealed, setTokenRevealed] = React.useState(false);
  const [tokenNotice, setTokenNotice] = React.useState(null);
  const [now, setNow] = React.useState(() => Date.now());
  const tokenDraftRef = React.useRef('');
  const tokenDraftEditSeqRef = React.useRef(0);
  const tokenInputRef = React.useRef(null);
  const tokenExpiry = React.useMemo(() => readTokenExpiry(tokenDraft), [tokenDraft]);
  const tokenExpired = Boolean(tokenExpiry && tokenExpiry.getTime() <= now);

  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    const bridge = typeof window !== 'undefined' ? window.electronAPI?.mcp : null;
    if (!bridge?.getInfo) return undefined;
    bridge.getInfo()
      .then((info) => {
        if (cancelled || !info?.success) return;
        if (info.httpUrl) setHttpUrl(info.httpUrl);
        if (info.stdioScriptPath) setStdioScriptPath(info.stdioScriptPath);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Mount does not fetch. Clicking Get token reads the same Bearer credential
  // the control panel uses, and may mint a fresh desktop JWT through the bridge.
  const loadMcpToken = React.useCallback(async () => {
    setTokenState((prev) => ({ ...prev, status: 'loading', error: null }));
    setTokenNotice(null);
    const startEditSeq = tokenDraftEditSeqRef.current;
    const missingMessage = () => (tokenDraftRef.current.trim()
      ? 'The app token could not be read. The pasted value will still be used.'
      : 'No MCP auth token available. Paste one or try again after signing in.');
    try {
      let token = await getControlAuthToken();
      const resolvedExpiry = readTokenExpiry(token || '');
      if (token && window.electronAPI && resolvedExpiry && resolvedExpiry.getTime() <= Date.now() + 5 * 60 * 1000) {
        try {
          token = await ensureValidToken('desktop') || token;
        } catch {
          // Keep the still-readable token instead of destroying auth state.
        }
      }
      if (token) {
        const refreshedExpiry = readTokenExpiry(token);
        if (refreshedExpiry && refreshedExpiry.getTime() <= Date.now()) {
          setTokenState({ status: 'error', error: 'Token service returned an expired token. Check the desktop clock and try again.' });
          return null;
        }
        setTokenState({ status: 'ready', error: null });
        if (tokenDraftEditSeqRef.current !== startEditSeq) {
          setTokenNotice('Kept your edited value.');
          return null;
        }
        tokenDraftRef.current = token;
        setTokenDraft(token);
        setTokenRevealed(false);
        return token;
      }
      setTokenState({ status: 'error', error: missingMessage() });
      return null;
    } catch (error) {
      setTokenState({ status: 'error', error: error?.message || missingMessage() });
      return null;
    }
  }, [ensureValidToken]);

  const probeServer = React.useCallback(async () => {
    if (!enabled) {
      setProbeState({ status: 'disabled', toolsCount: null, error: null });
      return;
    }
    setProbeState((prev) => ({ ...prev, status: 'checking', error: null }));
    try {
      const res = await fetch(httpUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        setProbeState({ status: 'error', toolsCount: null, error: `HTTP ${res.status}` });
        return;
      }
      const data = await res.json();
      setProbeState({
        status: data?.enabled === false ? 'disabled' : 'ready',
        toolsCount: Array.isArray(data?.tools) ? data.tools.length : null,
        error: null,
      });
    } catch {
      setProbeState({ status: 'unreachable', toolsCount: null, error: null });
    }
  }, [enabled, httpUrl]);

  React.useEffect(() => {
    if (!enabled) {
      setProbeState({ status: 'disabled', toolsCount: null, error: null });
      return undefined;
    }
    probeServer();
    return undefined;
  }, [enabled, probeServer]);

  const emitImmediateSync = React.useCallback((nextSettings) => {
    try {
      const sock = socketCtx?.socket || window.__controlSocketContext?.socket;
      if (sock?.connected) {
        sock.emit('appConfigSync', { patch: { mcp: nextSettings } });
      }
    } catch {
      // non-fatal; debounced subscriber also syncs
    }
  }, [socketCtx]);

  const handleToggleEnabled = () => {
    const nextEnabled = !enabled;
    const next = { enabled: nextEnabled, allowRemote };
    setMcpSettings({ enabled: nextEnabled });
    emitImmediateSync(next);
    showToast({
      title: nextEnabled ? 'MCP Server enabled' : 'MCP Server disabled',
      message: nextEnabled
        ? `Local AI clients can now configure Selah at ${httpUrl}.`
        : 'The /mcp endpoint is now closed.',
      variant: nextEnabled ? 'success' : 'info',
    });
  };

  const handleToggleRemote = () => {
    const nextRemote = !allowRemote;
    const next = { enabled, allowRemote: nextRemote };
    setMcpSettings({ allowRemote: nextRemote });
    emitImmediateSync(next);
    showToast({
      title: nextRemote ? 'Remote MCP access enabled' : 'MCP restricted to this computer',
      message: nextRemote
        ? 'LAN/Tailscale clients can connect to /mcp using a Bearer token.'
        : 'Only loopback (127.0.0.1 / localhost) clients can reach /mcp.',
      variant: nextRemote ? 'warning' : 'info',
    });
    if (nextRemote && !tokenDraft.trim() && tokenState.status !== 'loading') {
      void loadMcpToken();
    }
  };

  const handleGetToken = React.useCallback(async () => {
    const token = await loadMcpToken();
    if (token) {
      showToast({ title: 'MCP auth token ready', message: 'Copy it into your AI client MCP configuration.', variant: 'success' });
    }
  }, [loadMcpToken, showToast]);

  const httpConfigSnippet = React.useMemo(
    () => {
      const serverConfig = { url: httpUrl };
      const token = normalizeTokenInput(tokenDraft);
      // Remote MCP clients must present the Bearer token. Loopback configs stay clean.
      if (allowRemote && token) {
        serverConfig.headers = { Authorization: `Bearer ${token}` };
      }
      return JSON.stringify({
        mcpServers: {
          selah: {
            ...serverConfig,
          },
        },
      }, null, 2);
    },
    [allowRemote, httpUrl, tokenDraft]
  );

  const visibleHttpConfigSnippet = React.useMemo(
    () => {
      const serverConfig = { url: httpUrl };
      if (allowRemote && normalizeTokenInput(tokenDraft)) {
        serverConfig.headers = { Authorization: 'Bearer ••••' };
      }
      return JSON.stringify({ mcpServers: { selah: serverConfig } }, null, 2);
    },
    [allowRemote, httpUrl, tokenDraft]
  );

  const stdioConfigSnippet = React.useMemo(
    () => JSON.stringify({
      mcpServers: {
        selah: {
          command: 'node',
          args: [stdioScriptPath],
        },
      },
    }, null, 2),
    [stdioScriptPath]
  );

  const setupInstructions = `Set up the Selah MCP server in my AI client. Use the JSON copied from Selah Preferences > MCP Server as the starting configuration. Find the correct configuration location for this client and merge the selah entry without removing existing servers. Restart or reload the client, then list the Selah MCP tools to verify the connection.

Same computer: Keep Selah running and use ${httpUrl}. localhost and 127.0.0.1 refer to the computer running the agent.

Another computer: Connect both computers to the same trusted network or an authorized private network. In Selah Preferences > MCP Server, enable Allow LAN / Remote MCP Clients. Replace localhost or 127.0.0.1 in the copied URL with the Selah computer's reachable network IP or hostname, keeping the port and /mcp path. Get a current token using Get token in Selah and include it as the Bearer token in the JSON. Built-in HTTP is unencrypted; use a trusted encrypted tunnel or HTTPS proxy for remote credentials.

Treat the token as an admin credential and do not print or commit it. If it expires, ask me to get a new token in Selah; an expired token alone cannot authorize a replacement. For automatic renewal with the stdio bridge, follow docs/mcp-agent-setup.md and use an admin key stored securely.`;

  const copyValue = async (key, value, label, fallbackMessage = 'Select and copy the snippet manually.') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
      showToast({ title: `${label} copied`, message: 'Paste into your AI client MCP configuration.', variant: 'success' });
    } catch {
      showToast({ title: 'Copy failed', message: fallbackMessage, variant: 'error' });
    }
  };

  const copyAdminKey = async () => {
    try {
      const key = await window.electronAPI?.getAdminKey?.();
      if (!key) throw new Error('Admin key unavailable');
      await navigator.clipboard.writeText(key);
      showToast({ title: 'Admin key copied', message: 'Share it only with a trusted operator or agent.', variant: 'success' });
    } catch {
      showToast({ title: 'Could not copy admin key', message: 'Open Selah on the computer running the server and try again.', variant: 'error' });
    }
  };

  const statusBadge = () => {
    if (!enabled || probeState.status === 'disabled') {
      return {
        label: 'Disabled',
        cls: darkMode
          ? 'bg-gray-800 text-gray-400 border-gray-700'
          : 'bg-gray-100 text-gray-600 border-gray-200',
      };
    }
    if (probeState.status === 'ready') {
      return {
        label: probeState.toolsCount ? `Active · ${probeState.toolsCount} tools` : 'Active',
        cls: darkMode
          ? 'bg-[#8FCE72]/15 text-[#8FCE72] border-[#8FCE72]/30'
          : 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    }
    if (probeState.status === 'checking') {
      return {
        label: 'Checking…',
        cls: darkMode
          ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
          : 'bg-blue-50 text-blue-700 border-blue-200',
      };
    }
    return {
      label: 'Configured (server offline)',
      cls: darkMode
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
        : 'bg-amber-50 text-amber-800 border-amber-200',
    };
  };

  const badge = statusBadge();

  return (
    <div className="space-y-5" data-testid="mcp-settings-section">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className={`text-base font-semibold flex items-center gap-2 ${darkMode ? 'text-white' : 'text-gray-900'}`}>
            <Plug className="w-5 h-5" /> MCP Server
          </h3>
          <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
            Connect an AI assistant (Claude, Cursor, Antigravity, Codex) to inspect and change Selah settings in plain language.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            data-testid="mcp-status-badge"
            className={`text-[11px] font-semibold uppercase tracking-wide px-2.5 py-1 rounded-full border ${badge.cls}`}
          >
            {badge.label}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={probeServer}
            className="h-7 px-2 text-xs"
            title="Refresh MCP server status"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      <div
        role="button"
        tabIndex={0}
        onClick={handleToggleEnabled}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleToggleEnabled();
          }
        }}
        data-testid="mcp-enabled-toggle"
        className={`w-full text-left flex items-center justify-between gap-4 rounded-xl border p-4 cursor-pointer transition-all ${darkMode ? 'bg-[#282946]/40 border-[#282946] text-gray-100' : 'bg-white border-gray-200 text-gray-900'}`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
              Enable MCP Server for Config
            </span>
          </div>
          <p className={`text-xs mt-1 leading-relaxed ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
            Exposes Model Context Protocol tools and resources at <span className="font-mono">{httpUrl}</span> and via the stdio bridge (<span className="font-mono">server/mcp.js</span>).
          </p>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <Switch checked={enabled} onCheckedChange={handleToggleEnabled} aria-label="Enable MCP Server for Config" />
        </div>
      </div>

      <div
        role="button"
        tabIndex={0}
        onClick={handleToggleRemote}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleToggleRemote();
          }
        }}
        data-testid="mcp-allow-remote-toggle"
        className={`w-full text-left flex items-center justify-between gap-4 rounded-xl border p-4 cursor-pointer transition-all ${darkMode ? 'bg-[#282946]/40 border-[#282946] text-gray-100' : 'bg-white border-gray-200 text-gray-900'}`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
              Allow LAN / Remote MCP Clients
            </span>
          </div>
          <p className={`text-xs mt-1 leading-relaxed ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
            Off by default (loopback only). When enabled, non-local devices must send a valid Bearer token with <span className="font-mono">settings:write</span> permission.
          </p>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <Switch checked={allowRemote} onCheckedChange={handleToggleRemote} aria-label="Allow LAN / Remote MCP Clients" />
        </div>
      </div>

      {allowRemote && (
        <div className={`rounded-xl p-3.5 border flex gap-3 ${darkMode ? 'bg-amber-900/10 border-amber-800/30 text-amber-200/80' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            Remote MCP is enabled. Only share your admin/API Bearer token with trusted operators on your church LAN or tailnet.
          </div>
        </div>
      )}

      <div
        className={`rounded-xl border p-4 space-y-3 ${darkMode ? 'bg-[#282946]/40 border-[#282946]' : 'bg-white border-gray-200'}`}
        data-testid="mcp-auth-token-card"
        aria-busy={tokenState.status === 'loading'}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2 min-w-0">
            <KeyRound className="w-4 h-4 shrink-0 mt-0.5 text-gray-500" />
            <div>
              <div className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                MCP Auth Token
              </div>
              <p className={`text-xs mt-0.5 leading-relaxed ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                The Bearer token an AI client sends to <span className="font-mono">/mcp</span>. Click Get token to read it, or paste one. Only remote and LAN clients need it.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleGetToken}
            disabled={tokenState.status === 'loading'}
            data-testid="mcp-auth-token-get"
            className="h-7 px-2.5 text-xs shrink-0"
          >
            {tokenState.status === 'loading' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
            {tokenState.status === 'loading' ? 'Getting…' : 'Get token'}
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <Input
            ref={tokenInputRef}
            type={tokenRevealed ? 'text' : 'password'}
            value={tokenDraft}
            onChange={(event) => {
              tokenDraftEditSeqRef.current += 1;
              const nextValue = normalizeTokenInput(event.target.value);
              tokenDraftRef.current = nextValue;
              setTokenDraft(nextValue);
              setTokenNotice(null);
              setTokenState((prev) => (prev.error ? { status: 'idle', error: null } : prev));
            }}
            placeholder="Paste MCP bearer token"
            autoComplete="off"
            spellCheck={false}
            aria-label="MCP auth token"
            data-testid="mcp-auth-token-input"
            className={`h-9 text-xs font-mono ${darkMode ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-white'}`}
          />
          {tokenDraft ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setTokenRevealed((revealed) => !revealed)}
                aria-label={tokenRevealed ? 'Hide MCP auth token' : 'Reveal MCP auth token'}
                title={tokenRevealed ? 'Hide token' : 'Reveal token'}
                data-testid="mcp-auth-token-reveal"
                className="h-9 px-2 text-xs shrink-0"
              >
                {tokenRevealed ? 'Hide' : 'Reveal'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  tokenDraftEditSeqRef.current += 1;
                  tokenDraftRef.current = '';
                  setTokenDraft('');
                  setTokenRevealed(false);
                  setTokenNotice(null);
                  setTokenState({ status: 'idle', error: null });
                  requestAnimationFrame(() => tokenInputRef.current?.focus());
                }}
                aria-label="Clear MCP auth token field"
                title="Clear field only; the stored token stays valid"
                data-testid="mcp-auth-token-clear"
                className="h-9 px-2 text-xs shrink-0 flex items-center gap-1"
              >
                <X className="w-3.5 h-3.5" />
                Clear field
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              const value = normalizeTokenInput(tokenDraft);
              if (value) {
                copyValue('mcp-token', value, 'MCP token', 'Select and copy the token manually.');
              } else {
                showToast({ title: 'No token yet', message: 'Fetch the MCP auth token first, then copy it.', variant: 'info' });
              }
            }}
            className="h-9 px-2.5 text-xs shrink-0"
          >
            {copiedKey === 'mcp-token' ? <Check className="w-3.5 h-3.5 mr-1 text-emerald-500" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
            {copiedKey === 'mcp-token' ? 'Copied' : 'Copy token'}
          </Button>
        </div>

        <p className={`text-[11px] leading-relaxed ${darkMode ? 'text-gray-400' : 'text-gray-500'}`} data-testid="mcp-auth-token-helper">
          This is Selah's admin/API Bearer credential, not an MCP-only token. {!tokenDraft.trim() ? 'Click Get token to read it.' : tokenExpired ? 'This token has expired. Click Get token to fetch a fresh one.' : tokenExpiry ? (tokenExpiry.getTime() - now <= 5 * 60 * 1000 ? `Expires soon, ${tokenExpiry.toLocaleString()}.` : `Expires ${tokenExpiry.toLocaleString()}.`) : 'This token has no readable expiry.'}
        </p>

        {tokenNotice ? (
          <p className={`text-[11px] ${darkMode ? 'text-gray-400' : 'text-gray-600'}`} data-testid="mcp-auth-token-notice">
            {tokenNotice}
          </p>
        ) : null}

        {tokenState.status === 'error' ? (
          <p role="alert" className={`text-xs ${darkMode ? 'text-red-300' : 'text-red-600'}`} data-testid="mcp-auth-token-error">
            {tokenState.error}
          </p>
        ) : null}
      </div>

      <div className={`rounded-xl border p-4 space-y-3 ${darkMode ? 'bg-[#282946]/40 border-[#282946]' : 'bg-white border-gray-200'}`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>Set up with an AI agent</div>
            <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Copy these instructions and the JSON below for your agent.</p>
            <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>For automatic token renewal, copy the admin key on the computer running Selah. It grants broad access; share it only with someone you trust.</p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => copyValue('setup', setupInstructions, 'Agent setup instructions')} className="h-7 px-2.5 text-xs shrink-0">
            {copiedKey === 'setup' ? 'Copied' : 'Copy setup instructions'}
          </Button>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={copyAdminKey}>Copy admin key</Button>
        <pre className={`rounded-lg border p-3 text-[11px] whitespace-pre-wrap ${darkMode ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-gray-50 border-gray-200 text-gray-800'}`}>{setupInstructions}</pre>
      </div>

      <div className={`rounded-xl border p-4 space-y-3 ${darkMode ? 'bg-[#282946]/40 border-[#282946]' : 'bg-white border-gray-200'}`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
              Streamable HTTP Endpoint (Recommended)
            </div>
            <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
              For MCP clients that support HTTP servers directly.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => copyValue('http', httpConfigSnippet, 'HTTP MCP config', allowRemote && normalizeTokenInput(tokenDraft) ? 'Manual copy is masked. Use Copy token for the credential.' : 'Select and copy the snippet manually.')}
            className="h-7 px-2.5 text-xs shrink-0"
          >
            {copiedKey === 'http' ? <Check className="w-3.5 h-3.5 mr-1 text-emerald-500" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
            {copiedKey === 'http' ? 'Copied' : 'Copy JSON'}
          </Button>
        </div>
        <pre className={`rounded-lg border p-3 text-[11px] font-mono overflow-x-auto ${darkMode ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-gray-50 border-gray-200 text-gray-800'}`}>
          {visibleHttpConfigSnippet}
        </pre>
        {allowRemote && tokenDraft.trim() ? (
          <p className={`text-[11px] ${darkMode ? 'text-gray-400' : 'text-gray-600'}`} data-testid="mcp-http-mask-hint">
            Displayed Bearer is masked. Copy JSON writes the real token.
          </p>
        ) : null}
        {allowRemote && !tokenDraft.trim() ? (
          <p className={`text-xs ${darkMode ? 'text-amber-300' : 'text-amber-700'}`} data-testid="mcp-remote-token-warning">
            Remote clients need a token. Fetch or paste one before copying this config.
          </p>
        ) : null}
      </div>

      <div className={`rounded-xl border p-4 space-y-3 ${darkMode ? 'bg-[#282946]/40 border-[#282946]' : 'bg-white border-gray-200'}`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className={`text-sm font-medium flex items-center gap-1.5 ${darkMode ? 'text-white' : 'text-gray-900'}`}>
              <Terminal className="w-4 h-4" /> Stdio Bridge (Claude Desktop / Local CLI)
            </div>
            <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
              For clients that spawn a local stdio process. Selah must be running.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => copyValue('stdio', stdioConfigSnippet, 'Stdio MCP config')}
            className="h-7 px-2.5 text-xs shrink-0"
          >
            {copiedKey === 'stdio' ? <Check className="w-3.5 h-3.5 mr-1 text-emerald-500" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
            {copiedKey === 'stdio' ? 'Copied' : 'Copy JSON'}
          </Button>
        </div>
        <pre className={`rounded-lg border p-3 text-[11px] font-mono overflow-x-auto ${darkMode ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-gray-50 border-gray-200 text-gray-800'}`}>
          {stdioConfigSnippet}
        </pre>
      </div>

      <div className={`rounded-xl border p-4 ${darkMode ? 'bg-[#111231]/60 border-[#282946]' : 'bg-gray-50 border-gray-200'}`}>
        <div className={`text-xs font-semibold uppercase tracking-wide mb-2 ${darkMode ? 'text-gray-300' : 'text-gray-600'}`}>
          What you can ask your AI assistant
        </div>
        <ul className={`text-xs space-y-1.5 list-disc list-inside ${darkMode ? 'text-gray-400' : 'text-gray-600'}`}>
          <li>“Read my current Selah settings and summarize output styles.”</li>
          <li>“Enable Dark Mode and set Output 1 font size to 64.”</li>
          <li>“Set the Stream lower-third band height to 30% with gradient backdrop.”</li>
          <li>“Switch Sermon Assist to local mode using the base.en model.”</li>
        </ul>
      </div>
    </div>
  );
};

export default McpSettingsSection;
