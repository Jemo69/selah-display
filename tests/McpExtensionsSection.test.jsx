import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import McpExtensionsSection from '../src/components/McpExtensionsSection';

const { mockShowToast, mockGetToken } = vi.hoisted(() => ({
  mockShowToast: vi.fn(),
  mockGetToken: vi.fn(),
}));

vi.mock('../src/hooks/useToast', () => ({
  default: () => ({ showToast: mockShowToast, removeToast: () => {}, muted: false, toggleMute: () => {} }),
}));

vi.mock('../src/utils/controlAuth', () => ({ getControlAuthToken: mockGetToken }));
vi.mock('../src/utils/network', () => ({ resolveBackendOrigin: () => 'http://127.0.0.1:4000' }));

const jsonResponse = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => data,
});

let serverState;
let failNextPost;
let failNextGet;
let holdNextPost;
let releaseHeldPost;
let fetchMock;

beforeEach(() => {
  serverState = { enabled: false, extensions: [] };
  failNextPost = false;
  failNextGet = false;
  holdNextPost = false;
  releaseHeldPost = null;
  mockShowToast.mockClear();
  mockGetToken.mockReset();
  mockGetToken.mockResolvedValue('panel-token');

  fetchMock = vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;

    if (method === 'GET' && url.endsWith('/api/v1/mcp/extensions')) {
      if (failNextGet) {
        failNextGet = false;
        return jsonResponse({ success: false, error: 'List failed' }, 500);
      }
      return jsonResponse({ success: true, ...serverState });
    }
    if (method === 'PUT' && url.endsWith('/api/v1/mcp/extensions/settings')) {
      serverState.enabled = body.enabled;
      return jsonResponse({ success: true, enabled: serverState.enabled });
    }
    if (method === 'POST' && url.endsWith('/api/v1/mcp/extensions')) {
      if (holdNextPost) {
        holdNextPost = false;
        await new Promise((resolve) => { releaseHeldPost = resolve; });
      }
      if (failNextPost) return jsonResponse({ success: false, error: 'Command failed to start' }, 400);
      const extension = {
        id: 'fake-local-1',
        label: body.label,
        transport: body.transport,
        status: 'ready',
        toolCount: 1,
        tools: [{ name: 'echo', exposedName: 'ext__fake-local-1__echo', description: 'Echo text back.' }],
        lastError: null,
        installedAt: Date.now(),
      };
      serverState.extensions = [extension];
      return jsonResponse({ success: true, extension }, 201);
    }
    if (method === 'DELETE' && url.includes('/api/v1/mcp/extensions/')) {
      const id = decodeURIComponent(url.split('/').pop());
      serverState.extensions = serverState.extensions.filter((extension) => extension.id !== id);
      return jsonResponse({ success: true, removed: id });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderSection = () => render(<McpExtensionsSection darkMode={false} />);
const callsByMethod = (method) => fetchMock.mock.calls.filter(([, options]) => options?.method === method);

describe('McpExtensionsSection', () => {
  it('toggles extensions on and off with the stored auth token', async () => {
    renderSection();

    await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled());
    expect(screen.queryByTestId('mcp-extensions-install-card')).toBeNull();

    fireEvent.click(screen.getByTestId('mcp-extensions-toggle'));

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    const [enableCall] = callsByMethod('PUT');
    expect(JSON.parse(enableCall[1].body)).toEqual({ enabled: true });
    expect(enableCall[1].headers.Authorization).toBe('Bearer panel-token');

    fireEvent.click(screen.getByTestId('mcp-extensions-toggle'));

    await waitFor(() => expect(screen.queryByTestId('mcp-extensions-install-card')).toBeNull());
    const [, disableCall] = callsByMethod('PUT');
    expect(JSON.parse(disableCall[1].body)).toEqual({ enabled: false });
  });

  it('keeps the toggle inert until the initial state loads', async () => {
    let release;
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve(jsonResponse({ success: true, enabled: true, extensions: [] }));
    }));
    renderSection();

    expect(screen.getByRole('switch')).toBeDisabled();
    fireEvent.click(screen.getByTestId('mcp-extensions-toggle'));
    expect(callsByMethod('PUT')).toHaveLength(0);

    await waitFor(() => expect(typeof release).toBe('function'));
    release();
    await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled());
    expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy();
    // Settled: the early click must never have sent a PUT.
    expect(callsByMethod('PUT')).toHaveLength(0);
  });

  it('connects a local server with env vars, lists it, and removes it', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'My Local Server' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'node' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-args'), { target: { value: 'server.mjs\n--flag' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-env'), { target: { value: 'API_KEY=abc=def\nTOKEN=xyz' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extension-row-fake-local-1')).toBeTruthy());
    expect(screen.getByText('My Local Server')).toBeTruthy();
    expect(screen.getByText(/1 tool/)).toBeTruthy();
    expect(screen.getByText(/echo/)).toBeTruthy();

    const [postCall] = callsByMethod('POST');
    expect(JSON.parse(postCall[1].body)).toEqual({
      label: 'My Local Server',
      transport: 'stdio',
      command: 'node',
      args: ['server.mjs', '--flag'],
      env: { API_KEY: 'abc=def', TOKEN: 'xyz' },
    });

    fireEvent.click(screen.getByTestId('mcp-extension-remove-fake-local-1'));
    await waitFor(() => expect(screen.queryByTestId('mcp-extension-row-fake-local-1')).toBeNull());
    expect(callsByMethod('DELETE')[0][0]).toBe('http://127.0.0.1:4000/api/v1/mcp/extensions/fake-local-1');
  });

  it('names local code execution and the trust warning', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-transport-stdio')).toHaveTextContent(/runs code/i);
    expect(screen.getByTestId('mcp-extensions-local-warning')).toHaveTextContent(/only add mcp servers you trust/i);

    fireEvent.click(screen.getByTestId('mcp-extensions-transport-http'));
    expect(screen.queryByTestId('mcp-extensions-local-warning')).toBeNull();
  });

  it('connects a remote HTTP server with headers', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.click(screen.getByTestId('mcp-extensions-transport-http'));
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'Remote Docs' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-url'), { target: { value: 'https://example.com/mcp' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-headers'), { target: { value: 'Authorization: Bearer a:b' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extension-row-fake-local-1')).toBeTruthy());
    const [postCall] = callsByMethod('POST');
    expect(JSON.parse(postCall[1].body)).toEqual({
      label: 'Remote Docs',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer a:b' },
    });
  });

  it('surfaces a failed connection inline instead of pretending it worked', async () => {
    serverState.enabled = true;
    failNextPost = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'Broken Server' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'does-not-exist' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('Command failed to start');
    expect(screen.queryByTestId('mcp-extension-row-fake-local-1')).toBeNull();
    expect(screen.getByTestId('mcp-extensions-label')).toHaveValue('Broken Server');
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({
      variant: 'error',
      message: 'Command failed to start',
    }));
  });

  it('shows a clean error when the extensions API is absent', async () => {
    // Without the server slice, /api/v1/mcp/extensions answers the API 404.
    fetchMock.mockImplementation(async () => jsonResponse({ success: false, error: 'API endpoint not found' }, 404));
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('API endpoint not found');
    expect(screen.getByTestId('mcp-extensions-toggle')).toBeTruthy();
    expect(screen.getByTestId('mcp-extensions-list')).toBeTruthy();
  });

  it('reports a non-JSON response instead of pretending there are no extensions', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    }));
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('non-JSON');
  });

  it('locks the controls while a request is in flight', async () => {
    serverState.enabled = true;
    serverState.extensions = [{
      id: 'existing-1', label: 'Existing', transport: 'stdio', status: 'ready',
      toolCount: 0, tools: [], lastError: null,
    }];
    holdNextPost = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extension-row-existing-1')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'In Flight' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'node' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByRole('switch')).toBeDisabled());
    expect(screen.getByTestId('mcp-extensions-transport-stdio')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-transport-http')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-label')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-command')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-args')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-env')).toBeDisabled();
    expect(screen.getByTestId('mcp-extension-remove-existing-1')).toBeDisabled();
    expect(screen.getByTestId('mcp-extensions-add')).toBeDisabled();

    await waitFor(() => expect(typeof releaseHeldPost).toBe('function'));
    releaseHeldPost();
    await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled());
    expect(screen.getByTestId('mcp-extensions-label')).toBeEnabled();
  });

  it('reports a network failure without crashing the section', async () => {
    fetchMock.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('Failed to fetch');
    expect(screen.getByTestId('mcp-extensions-toggle')).toBeTruthy();
  });

  it('rejects a response without the extension state shape', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ success: true }));
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('unexpected response');
  });

  it('keeps the success toast when the follow-up refresh fails', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'Saves Fine' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'node' } });
    failNextGet = true;
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('Change saved, but the list could not refresh: List failed');
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'MCP extension connected', variant: 'success' }));
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'error' }));
    expect(screen.getByRole('switch')).toBeEnabled();
  });

  it('rejects a malformed env line before sending anything', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'Bad Env' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'node' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-env'), { target: { value: 'NO_EQUALS' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-error')).toBeTruthy());
    expect(screen.getByTestId('mcp-extensions-error')).toHaveTextContent('env: expected');
    expect(callsByMethod('POST')).toHaveLength(0);
  });
});
