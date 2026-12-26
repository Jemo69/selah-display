// src/speech/__tests__/quoteProvider.test.js
//
// The quote lane sends the pastor's actual words. The consent check must live
// at the fetch boundary, not only in the UI, so no caller can accidentally
// egress transcript text without explicit consent and a ready provider.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { requestQuote } from '../quoteProvider.js';

const originalFetch = globalThis.fetch;

const validReply = () => ({
  ok: true,
  json: async () => ({
    choices: [
      {
        message: {
          content: JSON.stringify({
            type: 'quote',
            content: 'Faith is not a feeling but a daily decision to trust',
            confidence: 90,
          }),
        },
      },
    ],
  }),
});

describe('requestQuote consent gate', () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn(async () => validReply());
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('does not call fetch without explicit consent, even for a ready cloud provider', async () => {
    const result = await requestQuote({
      providerId: 'openai',
      text: 'Faith is not a feeling but a daily decision to trust',
      apiKey: 'sk-test',
      consented: false,
      providerReady: true,
    });
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call fetch when the provider is not ready', async () => {
    const result = await requestQuote({
      providerId: 'openai',
      text: 'Faith is not a feeling but a daily decision to trust',
      apiKey: 'sk-test',
      consented: true,
      providerReady: false,
    });
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call fetch when no provider is configured', async () => {
    const result = await requestQuote({
      providerId: 'none',
      text: 'Faith is not a feeling but a daily decision to trust',
      consented: true,
      providerReady: true,
    });
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends only with consent and a ready provider', async () => {
    const result = await requestQuote({
      providerId: 'openai',
      text: 'Faith is not a feeling but a daily decision to trust',
      apiKey: 'sk-test',
      consented: true,
      providerReady: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ type: 'quote', confidence: 90 });
  });
});
