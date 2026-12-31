/**
 * macOS has no prebuilt local whisper.cpp engine in this build. The wizard
 * must not invite a volunteer to download multi-GB model files that the app
 * cannot run; it must point them to Cloud, Network, and Practice instead.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InstallEngineWizard from '../Speech/InstallEngineWizard';
import useSpeechStore, { speechDefaults } from '../../context/SpeechStore';

describe('InstallEngineWizard on macOS', () => {
  let originalAgent;
  let originalPlatform;
  const install = vi.fn(async () => ({ ok: false }));
  const installEngine = vi.fn(async () => ({ ok: false }));

  beforeEach(() => {
    originalAgent = navigator.userAgent;
    originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    });
    localStorage.clear();
    useSpeechStore.setState({ ...speechDefaults(), status: 'idle', health: null, lastError: null });
    install.mockClear();
    installEngine.mockClear();
    window.electronAPI = {
      speech: {
        getState: async () => ({
          installState: {
            engine: { installed: false, supported: false },
            installed: [],
            partials: [],
            activeDownloads: [],
            modelsDir: '/tmp/models',
          },
        }),
        onInstallState: () => () => {},
        onProgress: () => () => {},
        onError: () => () => {},
        install,
        installEngine,
      },
    };
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalAgent });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    delete window.electronAPI;
    vi.restoreAllMocks();
  });

  it('disables model Install and hides the Tiny shortcut, naming Cloud, Network, and Practice', async () => {
    render(<InstallEngineWizard darkMode={false} />);

    const installButton = await screen.findByTestId('speech-install-start');
    expect(installButton).toBeDisabled();
    expect(installButton).toHaveAttribute(
      'title',
      expect.stringMatching(/Cloud, Network, and Practice/)
    );
    expect(screen.queryByTestId('speech-install-tiny')).toBeNull();
    expect(screen.queryByTestId('speech-engine-install')).toBeNull();
    expect(screen.getByTestId('speech-install-mac-notice')).toHaveTextContent(
      /Cloud, Network, and Practice still work/
    );
    expect(screen.getByTestId('speech-engine-binary')).toHaveTextContent(
      /Cloud, Network, and Practice still work/
    );

    // A disabled button cannot start a multi-GB download.
    installButton.click();
    expect(install).not.toHaveBeenCalled();
    expect(installEngine).not.toHaveBeenCalled();
  });
});
