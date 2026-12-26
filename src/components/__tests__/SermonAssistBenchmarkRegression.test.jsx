// src/components/__tests__/SermonAssistBenchmarkRegression.test.jsx
//
// Regressions for the measured recommendation surface: selecting a suggested
// model must move the store, and a live session must block per-model benchmarks.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ModelBenchmarkPanel from '@/components/Speech/ModelBenchmarkPanel';
import useSpeechStore, { speechDefaults } from '@/context/SpeechStore';

const MEASURED = (modelId, wer, rtf) => ({
  modelId,
  measured: true,
  engineKind: 'whispercpp',
  backend: 'CUDA',
  wer,
  rtf,
  firstPartialMs: 900,
  reason: '',
});

const resetStore = (over = {}) => {
  useSpeechStore.setState({
    ...speechDefaults(),
    status: 'idle',
    health: null,
    lastError: null,
    benchmarkResults: [],
    benchmarkRunningId: null,
    ...over,
  });
};

describe('ModelBenchmarkPanel regressions', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
  });

  afterEach(() => {
    delete window.electronAPI;
    vi.restoreAllMocks();
  });

  it('commits the suggested model to SpeechStore after speech.selectModel succeeds', async () => {
    const selectModel = vi.fn(async () => ({ ok: true, verified: true }));
    window.electronAPI = { speech: { selectModel, gpuCapabilities: async () => null } };
    useSpeechStore.getState().recordBenchmarkResult(MEASURED('large-v3-turbo-q8_0', 0.05, 0.4));

    render(<ModelBenchmarkPanel darkMode={false} />);
    const button = screen.getByTestId('benchmark-use-suggested');
    expect(useSpeechStore.getState().modelId).toBe('large-v3');

    fireEvent.click(button);
    await waitFor(() => expect(selectModel).toHaveBeenCalledWith({ modelId: 'large-v3-turbo-q8_0' }));
    await waitFor(() => expect(useSpeechStore.getState().modelId).toBe('large-v3-turbo-q8_0'));
  });

  it('disables per-model Run while a live speech session is active', () => {
    window.electronAPI = { speech: { gpuCapabilities: async () => null } };
    resetStore({ status: 'listening' });

    render(<ModelBenchmarkPanel darkMode={false} />);
    const run = screen.getByTestId('benchmark-run-large-v3');
    expect(run).toBeDisabled();
    expect(run).toHaveAttribute('title', expect.stringMatching(/live speech session/i));
  });
});
