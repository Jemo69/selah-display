import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import McpSettingsSection from '../src/components/McpSettingsSection';
import useLyricsStore from '../src/context/LyricsStore';

const { mockShowToast, mockGetToken, mockWriteText, mockEnsureValidToken, mockClearStore } = vi.hoisted(() => ({
  mockShowToast: vi.fn(),
  mockGetToken: vi.fn(),
  mockWriteText: vi.fn(),
  mockEnsureValidToken: vi.fn(),
  mockClearStore: vi.fn(),
}));

vi.mock('@/hooks/useToast', () => ({
  default: () => ({ showToast: mockShowToast, removeToast: () => {}, muted: false, toggleMute: () => {} }),
}));

vi.mock('@/hooks/useAuth', () => ({ default: () => ({ ensureValidToken: mockEnsureValidToken }) }));

vi.mock('../src/utils/controlAuth', () => ({ getControlAuthToken: mockGetToken }));

const makeFakeJwt = (exp) => {
  const payload = btoa(JSON.stringify({ exp })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `preview.${payload}.signature`;
};

let fetchMock;

beforeEach(() => {
  localStorage.clear();
  useLyricsStore.setState({ mcpSettings: { enabled: true, allowRemote: false } });
  mockShowToast.mockClear();
  mockGetToken.mockReset();
  mockGetToken.mockResolvedValue('mcp-bearer-test-token');
  mockWriteText.mockReset();
  mockWriteText.mockResolvedValue();
  mockEnsureValidToken.mockReset();
  mockEnsureValidToken.mockResolvedValue('mcp-bearer-test-token');
  mockClearStore.mockReset();
  mockClearStore.mockResolvedValue();
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: mockWriteText },
    configurable: true,
  });
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, tools: ['get_app_config', 'update_app_config'] }),
  }));
  global.fetch = fetchMock;
});

afterEach(() => {
  cleanup();
  delete window.electronAPI;
});

describe('McpSettingsSection: MCP auth token surface', () => {

  it('copies the admin key only when requested and reports failures', async () => {
    const getAdminKey = vi.fn().mockResolvedValueOnce('admin-secret').mockResolvedValueOnce(null);
    window.electronAPI = { getAdminKey };
    render(<McpSettingsSection darkMode={false} />);
    expect(getAdminKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Copy admin key'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('admin-secret'));
    fireEvent.click(screen.getByText('Copy admin key'));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not copy admin key' })));
  });
  it('copies agent setup instructions without including the token', async () => {
    render(<McpSettingsSection darkMode={false} />);
    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'private-token' } });
    fireEvent.click(screen.getByText('Copy setup instructions'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalled());
    const instructions = mockWriteText.mock.calls.at(-1)[0];
    expect(instructions).toContain('merge the selah entry');
    expect(instructions).toContain('expired token alone cannot authorize');
    expect(instructions).toContain('Same computer:');
    expect(instructions).toContain('Another computer:');
    expect(instructions).toContain('reachable network IP or hostname');
    expect(instructions).not.toContain('private-token');
  });
  it('fetches on demand, then shows, reveals, copies, and clears the token', async () => {
    render(<McpSettingsSection darkMode={false} />);

    expect(screen.getByTestId('mcp-auth-token-get')).toBeTruthy();
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('');
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveAttribute('type', 'password');
    expect(mockGetToken).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('mcp-bearer-test-token'));
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'MCP auth token ready', variant: 'success' }));
    expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('This token has no readable expiry.');

    fireEvent.click(screen.getByTestId('mcp-auth-token-reveal'));
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveAttribute('type', 'text');

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveAttribute('type', 'password'));
    fireEvent.click(screen.getByTestId('mcp-auth-token-reveal'));
    expect(screen.getByTestId('mcp-auth-token-clear')).toHaveTextContent('Clear field');

    fireEvent.click(screen.getByText('Copy token'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('mcp-bearer-test-token'));

    fireEvent.click(screen.getByTestId('mcp-auth-token-clear'));
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('');
    expect(screen.queryByTestId('mcp-auth-token-reveal')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveFocus());
  });

  it('lets an entered token win over the fetched token for copy and remote config', async () => {
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('mcp-bearer-test-token'));

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-mcp-token-abc' } });
    fireEvent.click(screen.getByTestId('mcp-allow-remote-toggle'));
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('pasted-mcp-token-abc');
    expect(mockGetToken).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Copy token'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('pasted-mcp-token-abc'));

    fireEvent.click(screen.getAllByText('Copy JSON')[0]);
    await waitFor(() => expect(mockWriteText.mock.calls.length).toBeGreaterThan(1));
    const snippet = JSON.parse(mockWriteText.mock.calls.at(-1)[0]);
    expect(snippet.mcpServers.selah.url).toBeTruthy();
    expect(snippet.mcpServers.selah.headers.Authorization).toBe('Bearer pasted-mcp-token-abc');
    expect(screen.getByText(/Bearer ••••/)).toBeTruthy();
    expect(screen.getByTestId('mcp-http-mask-hint')).toHaveTextContent('Copy JSON writes the real token');
  });

  it('keeps loopback config free of the token', async () => {
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-mcp-token-abc' } });
    fireEvent.click(screen.getAllByText('Copy JSON')[0]);

    await waitFor(() => expect(mockWriteText).toHaveBeenCalled());
    const snippet = JSON.parse(mockWriteText.mock.calls[0][0]);
    expect(snippet.mcpServers.selah.headers).toBeUndefined();
  });

  it('auto-fetches an empty draft when remote access is enabled', async () => {
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-allow-remote-toggle'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('mcp-bearer-test-token'));
    expect(screen.queryByTestId('mcp-remote-token-warning')).toBeNull();
  });

  it('warns when remote access has no token', async () => {
    mockGetToken.mockResolvedValueOnce(null);
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-allow-remote-toggle'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-card')).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByTestId('mcp-auth-token-error')).toHaveTextContent('No MCP auth token available');
    expect(screen.getByTestId('mcp-remote-token-warning')).toBeTruthy();
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('');

    fireEvent.click(screen.getAllByText('Copy JSON')[0]);
    await waitFor(() => expect(mockWriteText).toHaveBeenCalled());
    const snippet = JSON.parse(mockWriteText.mock.calls[0][0]);
    expect(snippet.mcpServers.selah.headers).toBeUndefined();
  });

  it('clears a stale error when the operator pastes a token', async () => {
    mockGetToken.mockRejectedValueOnce(new Error('admin key missing'));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-error')).toBeTruthy());

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-mcp-token-abc' } });
    expect(screen.queryByTestId('mcp-auth-token-error')).toBeNull();
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('pasted-mcp-token-abc');
  });

  it('reports a missing token and refuses an empty copy', async () => {
    mockGetToken.mockResolvedValueOnce(null);
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-error')).toHaveTextContent('No MCP auth token available'));

    fireEvent.click(screen.getByText('Copy token'));
    expect(mockWriteText).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'No token yet' }));
  });

  it('does not overwrite a token pasted while a fetch is in flight', async () => {
    let resolveToken;
    mockGetToken.mockImplementation(() => new Promise((resolve) => { resolveToken = resolve; }));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    expect(screen.getByTestId('mcp-auth-token-card')).toHaveAttribute('aria-busy', 'true');
    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-during-fetch' } });
    resolveToken('mcp-bearer-test-token');

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-card')).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('pasted-during-fetch');
    expect(screen.getByTestId('mcp-auth-token-notice')).toHaveTextContent('Kept your edited value.');
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'MCP auth token ready' }));
    fireEvent.click(screen.getByTestId('mcp-auth-token-clear'));
    expect(screen.queryByTestId('mcp-auth-token-notice')).toBeNull();
  });

  it('refreshes an edited token when Get token is clicked again', async () => {
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'old-pasted' } });
    mockGetToken.mockResolvedValueOnce('fresh-fetched-token');
    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('fresh-fetched-token'));
  });

  it('keeps the pasted value in the error when the app token cannot be read during a fetch', async () => {
    let resolveToken;
    mockGetToken.mockImplementation(() => new Promise((resolve) => { resolveToken = resolve; }));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-mcp-token-abc' } });
    resolveToken(null);

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-error')).toHaveTextContent('pasted value will still be used'));
  });

  it('reports a clipboard failure', async () => {
    mockWriteText.mockRejectedValueOnce(new Error('denied'));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'pasted-mcp-token-abc' } });
    fireEvent.click(screen.getByText('Copy token'));

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Copy failed', message: 'Select and copy the token manually.', variant: 'error' })));
  });

  it('refreshes an expired token through the auth service without clearing store state', async () => {
    const expired = makeFakeJwt(Math.floor(Date.now() / 1000) - 60);
    window.electronAPI = { tokenStore: { get: vi.fn(), clear: mockClearStore } };
    mockGetToken.mockResolvedValue(expired);
    mockEnsureValidToken.mockResolvedValue('fresh-fetched-token');
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(mockEnsureValidToken).toHaveBeenCalledWith('desktop'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('fresh-fetched-token'));
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockClearStore).not.toHaveBeenCalled();
    expect(screen.queryByText(/has expired/i)).toBeNull();
  });

  it('shows the expiry when the fetched token carries a future expiry', async () => {
    mockGetToken.mockResolvedValueOnce(makeFakeJwt(Math.floor(Date.now() / 1000) + 3600));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('Expires'));
    expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('admin/API Bearer credential');
  });

  it('handles opaque and malformed tokens without an expiry', async () => {
    mockGetToken.mockResolvedValueOnce('opaque-token').mockResolvedValueOnce('preview.bad!.sig');
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('opaque-token'));
    expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('no readable expiry');

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('preview.bad!.sig'));
    expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('no readable expiry');
  });

  it('reports an expired token that survives a refresh', async () => {
    const expired = makeFakeJwt(Math.floor(Date.now() / 1000) - 60);
    window.electronAPI = { tokenStore: { get: vi.fn() } };
    mockGetToken.mockResolvedValue(expired);
    mockEnsureValidToken.mockResolvedValue(expired);
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-error')).toHaveTextContent('expired token'));
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('');
  });

  it('strips a pasted Bearer prefix before copying or writing config', async () => {
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.change(screen.getByTestId('mcp-auth-token-input'), { target: { value: 'Bearer pasted-mcp-token-abc' } });
    expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('pasted-mcp-token-abc');

    fireEvent.click(screen.getByText('Copy token'));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('pasted-mcp-token-abc'));
  });

  it('refreshes a near-expiry token through the auth service', async () => {
    const soon = makeFakeJwt(Math.floor(Date.now() / 1000) + 120);
    const fresh = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    window.electronAPI = { tokenStore: { get: vi.fn() } };
    mockGetToken.mockResolvedValue(soon);
    mockEnsureValidToken.mockResolvedValue(fresh);
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));

    await waitFor(() => expect(mockEnsureValidToken).toHaveBeenCalledWith('desktop'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue(fresh));
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mcp-auth-token-helper')).toHaveTextContent('Expires');
  });

  it('tells the operator to use Copy token if masked JSON cannot be copied', async () => {
    mockWriteText.mockRejectedValueOnce(new Error('denied'));
    render(<McpSettingsSection darkMode={false} />);

    fireEvent.click(screen.getByTestId('mcp-auth-token-get'));
    await waitFor(() => expect(screen.getByTestId('mcp-auth-token-input')).toHaveValue('mcp-bearer-test-token'));
    fireEvent.click(screen.getByTestId('mcp-allow-remote-toggle'));
    fireEvent.click(screen.getAllByText('Copy JSON')[0]);

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Copy failed',
      message: 'Manual copy is masked. Use Copy token for the credential.',
    })));
  });
});
