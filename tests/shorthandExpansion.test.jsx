import { useState } from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import useLyricsStore from '@/context/LyricsStore';
import useShorthandExpansion from '@/hooks/useShorthandExpansion';

const Field = ({ label = 'note' }) => {
  const [value, setValue] = useState('');
  return (
    <textarea
      aria-label={label}
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
};

const TextField = ({ label, type = 'text' }) => {
  const [value, setValue] = useState('');
  return (
    <input
      aria-label={label}
      type={type}
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
};

const Harness = () => {
  useShorthandExpansion();
  const [, setRenderCount] = useState(0);
  return (
    <div>
      <Field />
      <TextField label="title" />
      <TextField label="pin" type="password" />
      <TextField label="count" type="number" />
      <div data-shorthand-skip>
        <Field label="editor" />
      </div>
      {/* Re-rendering proves the controlled field's React state received the
          expansion, not just the DOM value. */}
      <button type="button" onClick={() => setRenderCount((n) => n + 1)}>force render</button>
    </div>
  );
};

const typeThenSpace = (field, text) => {
  field.focus();
  fireEvent.change(field, { target: { value: text } });
  try {
    field.setSelectionRange(text.length, text.length);
  } catch {
    // number inputs expose no caret API
  }
  fireEvent.keyDown(field, { key: ' ' });
};

const seed = (overrides = {}) => useLyricsStore.setState({
  shorthandsEnabled: true,
  shorthands: [
    { id: 'fc', trigger: 'fc', expansion: 'first corrections' },
    { id: 'ty', trigger: 'ty', expansion: 'thank you' },
  ],
  ...overrides,
});

describe('useShorthandExpansion', () => {
  beforeEach(() => {
    localStorage.clear();
    useLyricsStore.setState({ shorthandsEnabled: false, shorthands: [] });
  });

  it('replaces a trigger with its expansion when space is pressed', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    typeThenSpace(field, 'fc');

    expect(field.value).toBe('first corrections ');
  });

  it('matches case-insensitively but leaves other words alone', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    typeThenSpace(field, 'FC');
    expect(field.value).toBe('first corrections ');

    field.focus();
    fireEvent.change(field, { target: { value: 'afc' } });
    field.setSelectionRange(3, 3);
    const notPrevented = fireEvent.keyDown(field, { key: ' ' });
    expect(field.value).toBe('afc');
    expect(notPrevented).toBe(true);
  });

  it('does nothing while the feature is off', () => {
    seed({ shorthandsEnabled: false });
    render(<Harness />);

    const field = screen.getByLabelText('note');
    typeThenSpace(field, 'fc');

    expect(field.value).toBe('fc');
  });

  it('expands in a plain text input, not only a textarea', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('title');
    typeThenSpace(field, 'fc');

    expect(field.value).toBe('first corrections ');
  });

  it('leaves password and number inputs alone', () => {
    seed({
      shorthands: [
        { id: 'fc', trigger: 'fc', expansion: 'first corrections' },
        { id: 'twelve', trigger: '12', expansion: 'twelve' },
      ],
    });
    render(<Harness />);

    const pin = screen.getByLabelText('pin');
    typeThenSpace(pin, 'fc');
    expect(pin.value).toBe('fc');

    const count = screen.getByLabelText('count');
    typeThenSpace(count, '12');
    expect(count.value).toBe('12');
  });

  it('ignores the space when a modifier key is held', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    field.focus();
    fireEvent.change(field, { target: { value: 'fc' } });
    field.setSelectionRange(2, 2);
    const notPrevented = fireEvent.keyDown(field, { key: ' ', ctrlKey: true });

    expect(notPrevented).toBe(true);
    expect(field.value).toBe('fc');
  });

  it('leaves a text selection alone', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    field.focus();
    fireEvent.change(field, { target: { value: 'fc and stuff' } });
    field.setSelectionRange(2, 6);
    fireEvent.keyDown(field, { key: ' ' });

    expect(field.value).toBe('fc and stuff');
    expect(field.selectionStart).toBe(2);
    expect(field.selectionEnd).toBe(6);
  });

  it('ignores a space pressed during IME composition', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    field.focus();
    fireEvent.change(field, { target: { value: 'fc' } });
    field.setSelectionRange(2, 2);
    fireEvent.keyDown(field, { key: ' ', isComposing: true });

    expect(field.value).toBe('fc');
  });

  it('skips fields marked data-shorthand-skip', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('editor');
    typeThenSpace(field, 'fc');

    expect(field.value).toBe('fc');
  });

  it('keeps the expansion after a re-render, so the controlled field holds it', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    typeThenSpace(field, 'fc');
    expect(field.value).toBe('first corrections ');

    fireEvent.click(screen.getByText('force render'));

    expect(field.value).toBe('first corrections ');
  });

  it('expands mid-text without leaving a double space', () => {
    seed();
    render(<Harness />);

    const field = screen.getByLabelText('note');
    field.focus();
    fireEvent.change(field, { target: { value: 'give me ty now' } });
    field.setSelectionRange(10, 10);
    fireEvent.keyDown(field, { key: ' ' });

    // The space after "ty" is already there, so no second space is inserted.
    expect(field.value).toBe('give me thank you now');
    expect(field.selectionStart).toBe(17);
  });
});
