import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { HttpActionButtons } from '../src/components/HttpActionButton.jsx';
import useLyricsStore from '../src/context/LyricsStore.js';

describe('HTTP action header slot is opt-in', () => {
  beforeEach(() => {
    useLyricsStore.getState().setHttpActionButtons([]);
  });
  afterEach(cleanup);

  it('renders nothing when no action is configured', () => {
    render(<HttpActionButtons darkMode={false} />);
    expect(screen.queryByTitle('Add HTTP action button')).toBeNull();
    expect(screen.queryByText('HTTP Action')).toBeNull();
  });

  it('renders the configured action once one exists', () => {
    useLyricsStore.getState().setHttpActionButtons([
      { id: 'b1', label: 'Cue ATEM', url: 'http://host/cue', method: 'POST', headers: '', body: '', variables: [] },
    ]);
    render(<HttpActionButtons darkMode={false} />);
    expect(screen.getByText('Cue ATEM')).toBeTruthy();
  });
});
