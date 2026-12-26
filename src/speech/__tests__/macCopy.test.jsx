/**
 * One consistent macOS answer across setup surfaces: Cloud, Network, and
 * Practice. Volunteers on a Mac must not see three different sets of options
 * depending on which card they read.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { setupPlan } from '../setupPlan';
import QuickSetupCard from '../../components/Speech/QuickSetupCard';
import useSpeechStore, { speechDefaults } from '../../context/SpeechStore';

describe('macOS setup copy', () => {
  let originalAgent;

  beforeEach(() => {
    originalAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    localStorage.clear();
    useSpeechStore.setState({ ...speechDefaults(), status: 'idle', health: null, lastError: null });
    window.electronAPI = {
      speech: {
        getState: async () => ({ installState: { engine: { installed: false } } }),
        gpuCapabilities: async () => null,
        setSetupLock: async () => ({ ok: true }),
      },
    };
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalAgent });
    delete window.electronAPI;
    vi.restoreAllMocks();
  });

  it('names Cloud, Network, and Practice in the macOS plan and setup card', async () => {
    const plan = setupPlan({ platform: 'mac', engineInstalled: false });
    expect(plan.unsupportedPlatform).toBe(true);
    expect(plan.deviceNote).toMatch(/Cloud, Network, and Practice/);

    render(<QuickSetupCard darkMode={false} />);
    expect(await screen.findByTestId('speech-quick-setup-unavailable')).toHaveTextContent(
      /Cloud, Network, and Practice still work/
    );
    expect(screen.getByTestId('speech-quick-setup-start')).toBeDisabled();
  });
});
