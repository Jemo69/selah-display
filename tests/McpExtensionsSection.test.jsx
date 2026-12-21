import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import McpExtensionsSection from '../src/components/McpExtensionsSection';

const { mockShowToast, mockGetToken } = vi.hoisted(() => ({
  mockShowToast: vi.fn(),
  mockGetToken: vi.fn(),
}));

vi.mock('@/hooks/useToast', () => ({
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
let fetchMock;

beforeEach(() => {
  serverState = { enabled: false, extensions: [] };
  failNextPost = false;
  mockShowToast.mockClear();
  mockGetToken.mockReset();
  mockGetToken.mockResolvedValue('panel-token');

  fetchMock = vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;

    if (method === 'GET' && url.endsWith('/api/v1/mcp/extensions')) {
      return jsonResponse({ success: true, ...serverState });
    }
    if (method === 'PUT' && url.endsWith('/api/v1/mcp/extensions/settings')) {
      serverState.enabled = body.enabled;
      return jsonResponse({ success: true, enabled: serverState.enabled });
    }
    if (method === 'POST' && url.endsWith('/api/v1/mcp/extensions')) {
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
  global.fetch = fetchMock;
});

afterEach(() => {
  cleanup();
});

const renderSection = () => render(<McpExtensionsSection darkMode={false} />);

describe('McpExtensionsSection', () => {
  it('starts disabled and shows the install form after enabling', async () => {
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-toggle')).toBeTruthy());
    expect(screen.queryByTestId('mcp-extensions-install-card')).toBeNull();

    fireEvent.click(screen.getByTestId('mcp-extensions-toggle'));

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/api/v1/mcp/extensions/settings',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('connects a local server, lists it, and removes it', async () => {
    serverState.enabled = true;
    renderSection();

    await waitFor(() => expect(screen.getByTestId('mcp-extensions-install-card')).toBeTruthy());
    fireEvent.change(screen.getByTestId('mcp-extensions-label'), { target: { value: 'My Local Server' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-command'), { target: { value: 'node' } });
    fireEvent.change(screen.getByTestId('mcp-extensions-args'), { target: { value: 'server.mjs\n--flag' } });
    fireEvent.click(screen.getByTestId('mcp-extensions-add'));

    await waitFor(() => expect(screen.getByTestId('mcp-extension-row-fake-local-1')).toBeTruthy());
    expect(screen.getByText('My Local Server')).toBeTruthy();
    expect(screen.getByText(/1 tool/)).toBeTruthy();
    expect(screen.getByText(/echo/)).toBeTruthy();

    const postCall = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(JSON.parse(postCall[1].body)).toEqual({
      label: 'My Local Server',
      transport: 'stdio',
      command: 'node',
      args: ['server.mjs', '--flag'],
      env: {},
    });

    fireEvent.click(screen.getByTestId('mcp-extension-remove-fake-local-1'));
    await waitFor(() => expect(screen.queryByTestId('mcp-extension-row-fake-local-1')).toBeNull());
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
  });
});
