import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import useSpeechStore, { speechDefaults } from '../../context/SpeechStore';
import SermonAssistPanel from '../Speech/SermonAssistPanel';
import ProviderPicker, { unavailableProviderReason, providerDescriptionFor } from '../Speech/ProviderPicker';
import ModelCatalogList from '../Speech/ModelCatalogList';
import { getLastRuntimeUrl, setLastRuntimeUrl } from '../../hooks/useSpeechRuntime';

const defaultState = () => ({
  ...speechDefaults(),
  status: 'idle',
  health: null,
  lastError: null,
});

describe('SermonAssistPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    useSpeechStore.setState(defaultState());
  });

  afterEach(() => {
    cleanup();
    delete window.electronAPI;
    setLastRuntimeUrl(null);
  });

  it('renders zero DOM nodes while disabled (off by default)', () => {
    const { container } = render(<SermonAssistPanel darkMode={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('sermon-assist-open')).toBeNull();
    expect(screen.queryByTestId('speech-mode-indicator')).toBeNull();
    expect(screen.queryByTestId('speech-status-chip')).toBeNull();
  });

  it('renders safely with no props', () => {
    const { container } = render(<SermonAssistPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  /**
   * The only engine that can run today is the contract-conformant fake, which
   * ignores audio and replays a fixed sentence. `backend` reaches the renderer
   * on `speech:health`; before this guard it was read nowhere, so the rail
   * reported a bare "Local · large-v3" while emitting text the engine wrote
   * itself.
   */
  it('labels the engine as canned when the health payload says fake', () => {
    useSpeechStore.setState({
      enabled: true,
      status: 'transcribing',
      health: { backend: 'fake', model: 'large-v3', apiVersion: 1 },
    });
    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    const indicator = screen.getByTestId('speech-mode-indicator');
    expect(indicator).toHaveTextContent(/canned/i);
    expect(indicator).toHaveTextContent('not real transcription');
    // The configured mode is still shown, just never on its own.
    expect(indicator).toHaveTextContent('Local · large-v3');
    // The truth must lead, so the caveat cannot be skimmed past.
    expect(indicator.textContent.startsWith('TEST')).toBe(true);
    // "Transcribing" must not read as success next to canned output.
    expect(screen.getByTestId('speech-status-chip')).toHaveTextContent('Transcribing');
  });

  it('keeps the plain mode label for a real engine', () => {
    useSpeechStore.setState({
      enabled: true,
      status: 'transcribing',
      health: { backend: 'whispercpp', model: 'large-v3' },
    });
    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    const indicator = screen.getByTestId('speech-mode-indicator');
    expect(indicator).toHaveTextContent('Local · large-v3');
    expect(indicator).not.toHaveTextContent(/canned/i);
  });

  it('keeps the plain mode label before any health has arrived', () => {
    useSpeechStore.setState({ enabled: true, status: 'idle', health: null });
    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    const indicator = screen.getByTestId('speech-mode-indicator');
    expect(indicator).toHaveTextContent('Local · large-v3');
    expect(indicator).not.toHaveTextContent(/canned/i);
  });

  /**
   * THE BUG THE OPERATOR SAW: PROD selected, no engine binary on disk, and a
   * mode indicator that read like production was ready. The start now refuses,
   * but the rail must say so before the press, not after it fails.
   */
  it('says the engine is not installed when PROD is selected without a binary', async () => {
    useSpeechStore.setState({ enabled: true, status: 'idle', health: null, engineMode: 'prod' });
    window.electronAPI = {
      speech: {
        getState: async () => ({
          ok: true,
          installState: {
            engine: { installed: false, binDir: '/x/speech-engine/bin', supported: true, release: 'b5454' },
          },
        }),
        onInstallState: () => () => {},
      },
    };

    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    const indicator = screen.getByTestId('speech-mode-indicator');
    await waitFor(() => expect(indicator).toHaveTextContent(/not installed/i));
    expect(indicator).not.toHaveTextContent(/canned/i);
    expect(indicator).toHaveTextContent('User Preferences → Experimental → Speech & AI');
  });

  it('shows only a summon strip when enabled, then expands into the full rail', () => {
    useSpeechStore.setState({ enabled: true });
    render(<SermonAssistPanel darkMode={false} />);

    // collapsed: the summon affordance and nothing else
    expect(screen.getByTestId('sermon-assist-open')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Sermon Assist rail' })).toBeInTheDocument();
    expect(screen.queryByTestId('speech-mode-indicator')).toBeNull();

    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    expect(screen.queryByTestId('sermon-assist-open')).toBeNull();
    expect(screen.getByTestId('speech-mode-indicator')).toHaveTextContent('Local · large-v3');
    expect(screen.getByTestId('speech-status-chip')).toHaveTextContent('Idle');
    expect(screen.getByText('Transcript appears here when listening starts.')).toBeInTheDocument();
    expect(
      screen.getByText('Next lyric line, Bible verse, and sermon note suggestions appear here.')
    ).toBeInTheDocument();
    // Cold-start privacy note, and it must be honest: this rail only renders
    // when Sermon Assist is enabled, so copy telling the operator to "enable
    // Sermon Assist" could never be true here.
    expect(screen.getByTestId('speech-privacy-note')).toHaveTextContent(
      'Microphone is closed. Nothing is captured or sent until you press resume.'
    );
    expect(screen.getByTestId('speech-privacy-note')).not.toHaveTextContent(/enable Sermon Assist/i);

    // The mode indicator is PINNED below the scrolling body, not inside it, so
    // the local/cloud answer cannot scroll out of view on a short window.
    const modeIndicator = screen.getByTestId('speech-mode-indicator');
    const scrollBody = modeIndicator.closest('aside')?.querySelector('.overflow-y-auto');
    expect(scrollBody, 'the rail must keep a scrollable body').toBeTruthy();
    expect(scrollBody?.contains(modeIndicator)).toBe(false);

    fireEvent.click(screen.getByTestId('sermon-assist-collapse'));
    expect(screen.getByTestId('sermon-assist-open')).toBeInTheDocument();
    expect(screen.queryByTestId('speech-mode-indicator')).toBeNull();
  });

  it('reports the configured mode in the indicator', () => {
    useSpeechStore.setState({ enabled: true, where: 'cloud', cloudProviderId: null });
    render(<SermonAssistPanel />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));
    expect(screen.getByTestId('speech-mode-indicator')).toHaveTextContent('Cloud · not configured');
  });

  /**
   * A non-fatal engine error (missing VC++ runtime, unreadable model, timeout)
   * arrives while the status is still 'listening'. It used to be invisible:
   * the rail rendered `lastError` only when `status === 'error'`, and no speech
   * component subscribed to `speech:error` at all.
   */
  it('shows a non-fatal engine error while listening, and lets it be dismissed', () => {
    useSpeechStore.setState({
      enabled: true,
      engineMode: 'prod',
      status: 'listening',
      lastError: 'The speech engine cannot start because the Microsoft Visual C++ runtime is missing.',
    });
    render(<SermonAssistPanel />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    const banner = screen.getByTestId('speech-last-error');
    expect(banner).toHaveTextContent(/Visual C\+\+ runtime is missing/);
    expect(screen.getByTestId('speech-error-test-engine')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss engine error' }));
    expect(screen.queryByTestId('speech-last-error')).toBeNull();
  });

  it('shows the engine error banner by default with an opt-out toggle', () => {
    useSpeechStore.setState({
      enabled: true,
      engineMode: 'prod',
      status: 'listening',
      lastError: 'The speech engine cannot start.',
    });
    render(<SermonAssistPanel />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    expect(screen.getByTestId('speech-last-error')).toBeInTheDocument();
    expect(screen.getByTestId('speech-show-engine-errors-toggle')).toBeChecked();
  });

  it('hides the engine error banner when the operator opts out, and offers it back', () => {
    useSpeechStore.setState({
      enabled: true,
      engineMode: 'prod',
      status: 'listening',
      lastError: 'The speech engine cannot start.',
      ui: { ...speechDefaults().ui, showEngineErrors: false },
    });
    render(<SermonAssistPanel />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    expect(screen.queryByTestId('speech-last-error')).toBeNull();
    expect(screen.getByTestId('speech-last-error-hidden')).toHaveTextContent(/hidden/i);
    expect(screen.getByTestId('speech-show-engine-errors-toggle')).not.toBeChecked();

    // The toggle turns the banner back on without losing the stored error.
    fireEvent.click(screen.getByTestId('speech-show-engine-errors-toggle'));
    expect(screen.getByTestId('speech-last-error')).toHaveTextContent(/cannot start/);
    expect(useSpeechStore.getState().ui.showEngineErrors).toBe(true);

    // The one-line placeholder offers the same way back.
    fireEvent.click(screen.getByTestId('speech-show-engine-errors-toggle'));
    expect(screen.queryByTestId('speech-last-error')).toBeNull();
    fireEvent.click(screen.getByTestId('speech-show-hidden-error'));
    expect(screen.getByTestId('speech-last-error')).toBeInTheDocument();
  });

  it('surfaces a safe runtime link, preserves human errors over status tokens, and catches Test Engine failure', async () => {
    let errorListener = null;
    let statusListener = null;
    const remedy = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
    const human = 'The speech engine needs the Microsoft Visual C++ Runtime on Windows.';
    window.electronAPI = {
      speech: {
        onError: (listener) => { errorListener = listener; return () => { errorListener = null; }; },
        onStatus: (listener) => { statusListener = listener; return () => { statusListener = null; }; },
        testEngine: vi.fn(async () => { throw new Error('probe exploded'); }),
      },
    };
    useSpeechStore.setState({
      enabled: true,
      engineMode: 'prod',
      status: 'listening',
      lastError: null,
    });

    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    await act(async () => {
      errorListener?.({
        code: 'missing-vc-runtime',
        message: human,
        fatal: false,
        runtimeUrl: remedy,
      });
    });
    expect(screen.getByTestId('speech-last-error')).toHaveTextContent(/Visual C\+\+ Runtime/);
    expect(screen.getByTestId('speech-runtime-link')).toHaveAttribute('href', remedy);

    // A raw status token must never replace the actionable sentence.
    await act(async () => { statusListener?.({ status: 'error', reason: 'resource-limit' }); });
    expect(screen.getByTestId('speech-last-error')).toHaveTextContent(/Visual C\+\+ Runtime/);

    await act(async () => { fireEvent.click(screen.getByTestId('speech-error-test-engine')); });
    expect(useSpeechStore.getState().lastError).toMatch(/could not complete/i);
  });

  it('renders a selftest error payload runtimeUrl and clears it on success or dismissal', async () => {
    setLastRuntimeUrl(null);
    const remedy = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
    const testEngine = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'The Visual C++ Runtime is missing.', runtimeUrl: remedy })
      .mockResolvedValueOnce({ ok: true, reason: 'ok' })
      .mockResolvedValueOnce({ ok: false, message: 'The Visual C++ Runtime is still missing.', runtimeUrl: remedy });
    window.electronAPI = { speech: { testEngine } };
    useSpeechStore.setState({
      enabled: true,
      engineMode: 'prod',
      status: 'listening',
      lastError: 'An earlier engine error.',
    });

    render(<SermonAssistPanel darkMode={false} />);
    fireEvent.click(screen.getByTestId('sermon-assist-open'));

    await act(async () => { fireEvent.click(screen.getByTestId('speech-error-test-engine')); });
    expect(screen.getByTestId('speech-last-error')).toHaveTextContent(/Visual C\+\+ Runtime is missing/);
    expect(screen.getByTestId('speech-runtime-link')).toHaveAttribute('href', remedy);
    expect(getLastRuntimeUrl()).toBe(remedy);

    // A passing selftest clears both the sentence and the remedy link.
    await act(async () => { fireEvent.click(screen.getByTestId('speech-error-test-engine')); });
    expect(useSpeechStore.getState().lastError).toBeNull();
    expect(screen.queryByTestId('speech-runtime-link')).toBeNull();
    expect(getLastRuntimeUrl()).toBeNull();

    // A link from a failing selftest is cleared when the operator dismisses.
    act(() => { useSpeechStore.getState().setLastError('A new engine error.'); });
    await act(async () => { fireEvent.click(screen.getByTestId('speech-error-test-engine')); });
    expect(screen.getByTestId('speech-runtime-link')).toHaveAttribute('href', remedy);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss engine error' }));
    expect(screen.queryByTestId('speech-runtime-link')).toBeNull();
    expect(getLastRuntimeUrl()).toBeNull();
  });

  it('labels local engines unavailable on macOS without telling operators to choose whisper.cpp', () => {
    const originalAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    try {
      expect(unavailableProviderReason({ id: 'whispercpp', platforms: ['win', 'mac', 'linux'] }, 'mac'))
        .toMatch(/no prebuilt local engine for macOS/i);
      expect(unavailableProviderReason({ id: 'osondevice', platforms: ['win'] }, 'mac'))
        .toMatch(/cloud provider, a network engine, or Practice mode/i);
      expect(unavailableProviderReason({ id: 'sherpaonnx', platforms: ['win', 'mac', 'linux'] }, 'mac'))
        .not.toMatch(/choose whisper\.cpp instead/i);

      window.electronAPI = {
        speech: {
          getState: async () => ({ installState: { installed: [], partials: [], activeDownloads: [] } }),
          onInstallState: () => () => {},
          onProgress: () => () => {},
          onError: () => () => {},
        },
      };
      render(
        <>
          <ProviderPicker darkMode={false} />
          <ModelCatalogList darkMode={false} />
        </>
      );
      expect(screen.getByTestId('speech-provider-whispercpp')).toBeDisabled();
      expect(screen.getByTestId('speech-provider-unavailable-whispercpp'))
        .toHaveTextContent(/cloud provider, a network engine, or Practice mode/i);
      expect(screen.getByTestId('speech-card-install-large-v3')).toBeDisabled();
      // The catalogue's Linux "whisper.cpp" alternative is suppressed on macOS.
      const oson = screen.getByTestId('speech-provider-osondevice');
      expect(oson.textContent).not.toMatch(/whisper\.cpp/i);
      expect(oson.textContent).toMatch(/cloud provider, a network engine, or Practice mode/i);
      expect(providerDescriptionFor('Linux uses whisper.cpp (Tiny English is 78 MB); macOS currently uses cloud, network, or Practice.', 'mac'))
        .toMatch(/cloud provider, a network engine, or Practice mode/i);
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalAgent,
      });
    }
  });

  it('names cloud, network, and Practice instead of an install prompt on macOS', async () => {
    const originalAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    window.electronAPI = {
      speech: {
        getState: async () => ({
          engine: { installed: false },
          installState: { engine: { installed: false }, installed: [], partials: [], activeDownloads: [] },
        }),
        onInstallState: () => () => {},
        onProgress: () => () => {},
        onError: () => () => {},
      },
    };
    try {
      useSpeechStore.setState({ ...defaultState(), enabled: true, engineMode: 'prod', where: 'local' });
      render(<SermonAssistPanel darkMode={false} />);
      fireEvent.click(screen.getByTestId('sermon-assist-open'));
      // The indicator renders synchronously with the default label; the
      // async getState() from useEngineInstallState supplies the macOS
      // "engine missing" state a tick later. Wait on the text, not existence.
      const indicator = screen.getByTestId('speech-mode-indicator');
      await waitFor(() =>
        expect(indicator).toHaveTextContent(/Use a cloud provider, a network engine, or Practice mode/i)
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalAgent,
      });
    }
  });
});
