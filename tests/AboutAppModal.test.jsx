import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AboutAppModal } from '../src/components/AboutAppModal.jsx';

describe('AboutAppModal', () => {
  it('shows the running version, license, and upstream credit', () => {
    render(<AboutAppModal version="6.22.0" />);
    expect(screen.getByText('Version 6.22.0')).toBeTruthy();
    expect(screen.getByText(/Licensed under GPL-3.0/)).toBeTruthy();
    expect(screen.getByText(/Peter Alakembi/)).toBeTruthy();
    expect(screen.getByText(/David Okaliwe/)).toBeTruthy();
  });
});
