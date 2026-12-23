import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import UserPreferencesModal from '@/components/UserPreferencesModal';
import useBibleStore from '@/context/BibleStore';
import useLyricsStore from '@/context/LyricsStore';


describe('UserPreferencesModal', () => {
  beforeEach(() => {
    localStorage.clear();
    // The Experimental section mounts the MCP extensions panel, which asks the
    // backend for its state. Keep that request off the real network: without
    // the server slice it answers 404 and the panel shows its inline error.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: 'API endpoint not found' }),
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gates limited text scope behind the Experimental section', async () => {
    useLyricsStore.setState({ bibleTextScopeEnabled: false });
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    const toggle = screen.getByTestId('bible-text-scope-experimental-toggle');
    const card = toggle.closest('.rounded-xl');

    expect(screen.getByText('Limited Text Scope')).toBeTruthy();
    expect(within(card).getByText(/Feature Inactive:/)).toBeTruthy();
    expect(screen.getByTestId('mcp-extensions-section')).toBeTruthy();

    fireEvent.click(toggle);

    await waitFor(() => expect(useLyricsStore.getState().bibleTextScopeEnabled).toBe(true));
    expect(within(card).getByText(/Feature Active:/)).toBeTruthy();
  });

  it('trims translation previews by default and lets the user turn it off', () => {
    // Simulate settings persisted before this key existed: the trim must
    // still read as ON until the operator opts out.
    useBibleStore.setState({
      settings: { ...useBibleStore.getState().settings, truncateVersionPreviews: undefined },
    });

    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="bible" />);

    const switchControl = screen.getByLabelText('Trim long verses in translation previews');
    expect(switchControl.getAttribute('data-state')).toBe('checked');

    fireEvent.click(screen.getByTestId('truncate-version-previews-toggle'));

    expect(useBibleStore.getState().settings.truncateVersionPreviews).toBe(false);
    expect(screen.getByLabelText('Trim long verses in translation previews').getAttribute('data-state')).toBe('unchecked');
  });

  it('mounts the MCP auth token control in the MCP section', () => {
    useLyricsStore.setState({ mcpSettings: { enabled: true, allowRemote: false } });
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="mcp" />);

    expect(screen.getByTestId('mcp-auth-token-get')).toBeTruthy();
    expect(screen.getByTestId('mcp-auth-token-input')).toBeTruthy();
  });

});
