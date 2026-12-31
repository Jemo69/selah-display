import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import LiveChangeGraphic from '../LiveChangeGraphic';

const countdown = (patch) => ({
  id: 'change-1',
  endsAt: Date.now() + 90_000,
  patch: { kind: 'countdown', label: 'Service starts in', seconds: 90, ...patch },
});

describe('LiveChangeGraphic countdown sizing', () => {
  it('keeps the original 48px digits and 20px label when size is omitted', () => {
    render(<LiveChangeGraphic change={countdown({ size: undefined })} />);
    const label = screen.getByText('Service starts in');
    expect(label.parentElement.style.fontSize).toBe('48px');
    expect(label.style.fontSize).toBe('20px');
  });

  it('scales digits and label when the preview supplied a size', () => {
    render(<LiveChangeGraphic change={countdown({ size: 120 })} />);
    const label = screen.getByText('Service starts in');
    expect(label.parentElement.style.fontSize).toBe('120px');
    expect(label.style.fontSize).toBe('50px');
    expect(screen.getByText(/^\d+:\d\d$/).textContent).toMatch(/^\d+:\d\d$/);
  });

  it('renders nothing while the change is hidden', () => {
    const { container } = render(<LiveChangeGraphic change={{ ...countdown({ size: 48 }), hidden: true }} />);
    expect(container.firstChild).toBeNull();
  });
});
