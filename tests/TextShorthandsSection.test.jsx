import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import useLyricsStore from '@/context/LyricsStore';
import UserPreferencesModal from '@/components/UserPreferencesModal';

const resetStore = () => {
  localStorage.clear();
  useLyricsStore.setState({ shorthandsEnabled: false, shorthands: [] });
};

describe('Text Shorthands preferences', () => {
  beforeEach(resetStore);

  it('saves a trigger and its expansion, and removes it again', async () => {
    const user = userEvent.setup();
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    expect(screen.getByTestId('shorthand-experimental-card')).toBeTruthy();
    expect(screen.getByText(/No shorthands yet/)).toBeTruthy();

    await user.click(screen.getByTestId('shorthand-add'));
    await user.type(screen.getByLabelText('Shorthand 1 trigger'), 'fc');
    await user.type(screen.getByLabelText('Shorthand 1 expansion'), 'first corrections');

    const [row] = useLyricsStore.getState().shorthands;
    expect(row.trigger).toBe('fc');
    expect(row.expansion).toBe('first corrections');

    await user.click(screen.getByTestId(`shorthand-remove-${row.id}`));
    expect(useLyricsStore.getState().shorthands).toEqual([]);
    expect(screen.getByText(/No shorthands yet/)).toBeTruthy();
  });

  it('keeps a trigger to one word so it can never be saved in a shape that cannot match', async () => {
    const user = userEvent.setup();
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    await user.click(screen.getByTestId('shorthand-add'));
    await user.type(screen.getByLabelText('Shorthand 1 trigger'), 'f c');

    expect(screen.getByLabelText('Shorthand 1 trigger').value).toBe('fc');
    expect(useLyricsStore.getState().shorthands[0].trigger).toBe('fc');
  });

  it('marks rows that cannot expand, so a dead row is not silent', async () => {
    const user = userEvent.setup();
    useLyricsStore.setState({
      shorthandsEnabled: false,
      shorthands: [
        { id: 'one', trigger: 'fc', expansion: 'first corrections' },
        { id: 'two', trigger: 'FC', expansion: 'duplicate trigger' },
        { id: 'three', trigger: 'ty', expansion: '' },
        { id: 'four', trigger: 'a b', expansion: 'spaced trigger' },
      ],
    });
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    expect(screen.queryByTestId('shorthand-warning-one')).toBeNull();
    // A trigger with whitespace can never match, so the card must warn about
    // it rather than trust its own copy of the matching rules.
    expect(screen.getByTestId('shorthand-warning-four')).toBeTruthy();
    expect(screen.getByTestId('shorthand-warning-two')).toBeTruthy();
    expect(screen.getByTestId('shorthand-warning-three')).toBeTruthy();

    await user.type(screen.getByLabelText('Shorthand 3 expansion'), 'thank you');
    expect(screen.queryByTestId('shorthand-warning-three')).toBeNull();
  });

  it('does not warn about a valid saved row that has no id yet', () => {
    useLyricsStore.setState({
      shorthandsEnabled: true,
      shorthands: [{ trigger: 'fc', expansion: 'first corrections' }],
    });
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    expect(screen.queryByTestId('shorthand-warning-0')).toBeNull();
    expect(screen.getByLabelText('Shorthand 1 trigger').value).toBe('fc');
  });

  it('edits and deletes id-less saved rows one at a time', async () => {
    const user = userEvent.setup();
    useLyricsStore.setState({
      shorthandsEnabled: true,
      shorthands: [
        { trigger: 'fc', expansion: 'first corrections' },
        { trigger: 'ty', expansion: 'thank you' },
      ],
    });
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    const secondTrigger = screen.getByTestId('shorthand-trigger-1');
    await user.clear(secondTrigger);
    await user.type(secondTrigger, 'zz');

    let saved = useLyricsStore.getState().shorthands;
    expect(saved[0].trigger).toBe('fc');
    expect(saved[1].trigger).toBe('zz');

    await user.click(screen.getByTestId('shorthand-remove-0'));

    saved = useLyricsStore.getState().shorthands;
    expect(saved).toHaveLength(1);
    expect(saved[0].trigger).toBe('zz');
  });

  it('turns the feature on and writes the same flag the app reads', async () => {
    const user = userEvent.setup();
    render(<UserPreferencesModal darkMode={false} onClose={() => {}} initialSection="experimental" />);

    const toggle = screen.getByTestId('shorthand-experimental-toggle');
    expect(toggle.getAttribute('data-state')).toBe('unchecked');

    await user.click(toggle);

    expect(useLyricsStore.getState().shorthandsEnabled).toBe(true);
    expect(screen.getByTestId('shorthand-experimental-toggle').getAttribute('data-state')).toBe('checked');
    expect(screen.getByText(/Feature Active:/)).toBeTruthy();
  });

});
