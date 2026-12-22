import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  AlertTriangle,
  Check,
  Globe,
  Plug,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
} from 'lucide-react';
import useToast from '../hooks/useToast';
import { getControlAuthToken } from '../utils/controlAuth';
import { resolveBackendOrigin } from '../utils/network';

const parseLines = (text) => String(text || '')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean);

const parseKeyValueLines = (text, separator, field) => {
  const out = Object.create(null);
  for (const line of parseLines(text)) {
    const index = line.indexOf(separator);
    if (index < 1) throw new Error(`${field}: expected "${field === 'env' ? 'KEY=value' : 'Name: value'}"`);
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    out[key] = value;
  }
  return out;
};

const transportLabel = (transport) => ({
  stdio: 'Local process',
  http: 'Remote HTTP',
}[transport] || transport);

const statusStyle = (status, darkMode) => {
  if (status === 'ready') {
    return darkMode
      ? 'bg-[#8FCE72]/15 text-[#8FCE72] border-[#8FCE72]/30'
      : 'bg-emerald-50 text-emerald-700 border-emerald-200';
  }
  if (status === 'connecting') {
    return darkMode
      ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
      : 'bg-blue-50 text-blue-700 border-blue-200';
  }
  return darkMode
    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
    : 'bg-amber-50 text-amber-800 border-amber-200';
};

const McpExtensionsSection = ({ darkMode }) => {
  const { showToast } = useToast();
  const [state, setState] = React.useState({ enabled: false, extensions: [] });
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [transport, setTransport] = React.useState('stdio');
  const [label, setLabel] = React.useState('');
  const [command, setCommand] = React.useState('');
  const [argsText, setArgsText] = React.useState('');
  const [envText, setEnvText] = React.useState('');
  const [url, setUrl] = React.useState('');
  const [headersText, setHeadersText] = React.useState('');

  const api = React.useCallback(async (path = '', options = {}) => {
    const token = await getControlAuthToken();
    const origin = resolveBackendOrigin();
    const response = await fetch(`${origin}/api/v1/mcp/extensions${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {}),
      },
    });
    let data = {};
    let parsed = true;
    try {
      data = await response.json();
    } catch {
      parsed = false;
    }
    if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
    if (!parsed) throw new Error('MCP extensions API returned a non-JSON response');
    return data;
  }, []);

  const refresh = React.useCallback(async () => {
    const data = await api('');
    if (typeof data?.enabled !== 'boolean' || !Array.isArray(data?.extensions)) {
      throw new Error('MCP extensions API returned an unexpected response');
    }
    setState({
      enabled: data.enabled,
      extensions: data.extensions,
    });
    setError(null);
    return data;
  }, [api]);

  React.useEffect(() => {
    let cancelled = false;
    refresh()
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [refresh]);

  const run = async (action, successTitle) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err.message);
      showToast({ title: 'MCP extension error', message: err.message, variant: 'error' });
      setBusy(false);
      return;
    }
    if (successTitle) showToast({ title: successTitle, variant: 'success' });
    // The mutation already landed; a failed reload must not report it as failed.
    try {
      await refresh();
    } catch (err) {
      setError(`Change saved, but the list could not refresh: ${err.message}`);
    }
    setBusy(false);
  };

  const handleToggle = (checked) => run(
    () => api('/settings', { method: 'PUT', body: JSON.stringify({ enabled: checked }) }),
    checked ? 'MCP extensions enabled' : 'MCP extensions disabled',
  );

  const resetForm = () => {
    setLabel('');
    setCommand('');
    setArgsText('');
    setEnvText('');
    setUrl('');
    setHeadersText('');
  };

  const handleAdd = () => run(async () => {
    const payload = { label: label.trim(), transport };
    if (transport === 'stdio') {
      payload.command = command.trim();
      payload.args = parseLines(argsText);
      payload.env = parseKeyValueLines(envText, '=', 'env');
    } else {
      payload.url = url.trim();
      payload.headers = parseKeyValueLines(headersText, ':', 'headers');
    }
    await api('', { method: 'POST', body: JSON.stringify(payload) });
    resetForm();
  }, 'MCP extension connected');

  const handleRemove = (extension) => run(
    () => api(`/${encodeURIComponent(extension.id)}`, { method: 'DELETE' }),
    `Removed ${extension.label}`,
  );

  const isDark = Boolean(darkMode);
  const card = isDark ? 'bg-[#282946]/40 border-[#282946] text-gray-100' : 'bg-white border-gray-200 text-gray-900';
  const muted = isDark ? 'text-gray-400' : 'text-gray-500';
  const inset = isDark ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-gray-50 border-gray-200 text-gray-800';

  return (
    <div className="space-y-4" data-testid="mcp-extensions-section">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className={`text-base font-semibold flex items-center gap-2 ${isDark ? 'text-white' : 'text-gray-900'}`}>
            <Plug className="w-5 h-5" /> MCP Extensions
            <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${isDark ? 'bg-amber-500/20 text-amber-300 border-amber-500/30' : 'bg-amber-100 text-amber-800 border-amber-300'}`}>
              Experimental
            </span>
          </h3>
          <p className={`text-xs mt-1 leading-relaxed ${muted}`}>
            Connect Selah to other MCP servers, on this computer or over the network. Their tools join this
            session until you remove them or Selah restarts. Only add servers you trust: their tools run with
            your Selah permissions.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setLoading(true);
            refresh()
              .catch((err) => setError(err.message))
              .finally(() => setLoading(false));
          }}
          disabled={busy || loading}
          className="h-7 px-2 text-xs shrink-0"
          title="Refresh MCP extensions"
          aria-label="Refresh MCP extensions"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      <div
        onClick={() => { if (!busy && !loading) handleToggle(!state.enabled); }}
        data-testid="mcp-extensions-toggle"
        className={`w-full text-left flex items-center justify-between gap-4 rounded-xl border p-4 transition-all ${busy || loading ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'} ${card}`}
      >
        <div className="min-w-0 flex-1">
          <span className={`text-sm font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>
            Enable temporary MCP extensions
          </span>
          <p className={`text-xs mt-1 leading-relaxed ${muted}`}>
            Off by default. Turning this off disconnects and removes every extension immediately.
          </p>
        </div>
        <div onClick={(event) => event.stopPropagation()}>
          <Switch
            checked={state.enabled}
            onCheckedChange={handleToggle}
            disabled={busy || loading}
            aria-label="Enable temporary MCP extensions"
          />
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          data-testid="mcp-extensions-error"
          className={`rounded-xl border p-3 text-xs flex items-start gap-2 ${isDark ? 'bg-red-900/10 border-red-800/40 text-red-300' : 'bg-red-50 border-red-200 text-red-700'}`}
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      ) : null}

      {state.enabled ? (
        <form
          className={`rounded-xl border p-4 space-y-3 ${card}`}
          data-testid="mcp-extensions-install-card"
          onSubmit={(event) => {
            event.preventDefault();
            const ready = label.trim() && (transport === 'stdio' ? command.trim() : url.trim());
            if (ready && !busy && !loading) handleAdd();
          }}
        >
          <div className={`text-sm font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>Connect a server</div>

          <div className="flex gap-2" role="group" aria-label="Server transport">
            <Button
              type="button"
              variant={transport === 'stdio' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setTransport('stdio')}
              disabled={busy || loading}
              data-testid="mcp-extensions-transport-stdio"
              aria-pressed={transport === 'stdio'}
              className="h-8 px-3 text-xs"
            >
              <Terminal className="w-3.5 h-3.5 mr-1" /> Local process (runs code on this computer)
            </Button>
            <Button
              type="button"
              variant={transport === 'http' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setTransport('http')}
              disabled={busy || loading}
              data-testid="mcp-extensions-transport-http"
              aria-pressed={transport === 'http'}
              className="h-8 px-3 text-xs"
            >
              <Globe className="w-3.5 h-3.5 mr-1" /> Remote URL
            </Button>
          </div>

          {transport === 'stdio' ? (
            <p
              data-testid="mcp-extensions-local-warning"
              className={`text-[11px] leading-relaxed ${isDark ? 'text-amber-300' : 'text-amber-700'}`}
            >
              Only add MCP servers you trust: a local server runs code on this computer.
            </p>
          ) : null}

          <Input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={busy || loading}
            placeholder="Name (shown in this list)"
            aria-label="MCP extension name"
            data-testid="mcp-extensions-label"
            className={`h-9 text-xs ${isDark ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-white'}`}
          />

          {transport === 'stdio' ? (
            <>
              <Input
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                disabled={busy || loading}
                placeholder="Command, e.g. node or uvx"
                autoComplete="off"
                spellCheck={false}
                aria-label="MCP extension command"
                data-testid="mcp-extensions-command"
                className={`h-9 text-xs font-mono ${isDark ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-white'}`}
              />
              <textarea
                value={argsText}
                onChange={(event) => setArgsText(event.target.value)}
                disabled={busy || loading}
                placeholder="Arguments, one per line"
                autoComplete="off"
                spellCheck={false}
                aria-label="MCP extension arguments"
                data-testid="mcp-extensions-args"
                rows={2}
                className={`w-full rounded-lg border p-2.5 text-xs font-mono resize-y ${inset}`}
              />
              <textarea
                value={envText}
                onChange={(event) => setEnvText(event.target.value)}
                disabled={busy || loading}
                placeholder="Environment variables, KEY=value per line (optional)"
                autoComplete="off"
                spellCheck={false}
                aria-label="MCP extension environment"
                data-testid="mcp-extensions-env"
                rows={2}
                className={`w-full rounded-lg border p-2.5 text-xs font-mono resize-y ${inset}`}
              />
            </>
          ) : (
            <>
              <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                disabled={busy || loading}
                placeholder="https://example.com/mcp"
                autoComplete="off"
                spellCheck={false}
                aria-label="MCP extension URL"
                data-testid="mcp-extensions-url"
                className={`h-9 text-xs font-mono ${isDark ? 'bg-gray-950 border-gray-800 text-gray-200' : 'bg-white'}`}
              />
              <textarea
                value={headersText}
                onChange={(event) => setHeadersText(event.target.value)}
                disabled={busy || loading}
                placeholder="Headers, Name: value per line (optional)"
                autoComplete="off"
                spellCheck={false}
                aria-label="MCP extension headers"
                data-testid="mcp-extensions-headers"
                rows={2}
                className={`w-full rounded-lg border p-2.5 text-xs font-mono resize-y ${inset}`}
              />
            </>
          )}

          <Button
            type="submit"
            disabled={busy || loading || !label.trim() || (transport === 'stdio' ? !command.trim() : !url.trim())}
            data-testid="mcp-extensions-add"
            className="h-8 px-3 text-xs"
          >
            {busy ? <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Plus className="w-3.5 h-3.5 mr-1" />}
            Connect
          </Button>
        </form>
      ) : null}

      <div className="space-y-2" data-testid="mcp-extensions-list">
        {state.extensions.length === 0 ? (
          <div className={`rounded-xl border border-dashed p-4 text-xs ${isDark ? 'border-gray-800 text-gray-500' : 'border-gray-300 text-gray-500'}`}>
            {state.enabled ? 'No extensions connected yet.' : 'Enable extensions to connect an MCP server.'}
          </div>
        ) : (
          state.extensions.map((extension) => (
            <div
              key={extension.id}
              data-testid={`mcp-extension-row-${extension.id}`}
              className={`rounded-xl border p-3.5 space-y-2 ${card}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`text-sm font-medium truncate ${isDark ? 'text-white' : 'text-gray-900'}`}>
                      {extension.label}
                    </span>
                    <span className={`text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded-full border ${statusStyle(extension.status, isDark)}`}>
                      {extension.status === 'ready' ? 'Connected' : extension.status === 'connecting' ? 'Connecting' : 'Disconnected'}
                    </span>
                    <span className={`text-[10px] px-2 py-0.5 rounded-full border ${isDark ? 'bg-gray-800 text-gray-300 border-gray-700' : 'bg-gray-100 text-gray-600 border-gray-200'}`}>
                      {transportLabel(extension.transport)}
                    </span>
                  </div>
                  <div className={`text-[11px] mt-1 ${muted}`}>
                    {extension.toolCount} {extension.toolCount === 1 ? 'tool' : 'tools'}
                    {extension.tools?.length
                      ? ` · ${extension.tools.map((tool) => tool.name).slice(0, 4).join(', ')}${extension.tools.length > 4 ? '…' : ''}`
                      : ''}
                  </div>
                  {extension.lastError ? (
                    <div className={`text-[11px] mt-1 ${isDark ? 'text-amber-300' : 'text-amber-700'}`}>{extension.lastError}</div>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRemove(extension)}
                  disabled={busy || loading}
                  data-testid={`mcp-extension-remove-${extension.id}`}
                  aria-label={`Remove ${extension.label}`}
                  title="Disconnect and remove"
                  className="h-7 px-2 text-xs shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          ))
        )}
      </div>

      {state.extensions.length > 0 ? (
        <p className={`text-[11px] flex items-center gap-1.5 ${muted}`} data-testid="mcp-extensions-temporary-note">
          <Check className="w-3.5 h-3.5" /> Temporary: everything disconnects when Selah restarts.
        </p>
      ) : null}
    </div>
  );
};

export default McpExtensionsSection;
