import { beforeEach, describe, expect, it } from 'vitest';
import { useOnboardStore, ROLE_HIDDEN, CHECKLIST_TASKS } from '../src/context/OnboardStore.js';

describe('OnboardStore', () => {
  beforeEach(() => {
    useOnboardStore.setState({
      role: 'all',
      explainMode: false,
      checklist: Object.fromEntries(CHECKLIST_TASKS.map((t) => [t.id, false])),
      actionLog: [],
      spotlightDone: false,
      demoLoaded: false,
    });
  });

  it('hides advanced preference sections for the operator role', () => {
    expect(ROLE_HIDDEN.all).toEqual([]);
    expect(ROLE_HIDDEN.operator).toEqual(expect.arrayContaining(['httpActions', 'automation']));
    expect(ROLE_HIDDEN.operator).not.toContain('bible');
  });

  it('completes checklist tasks and logs the newest action first', () => {
    const store = useOnboardStore.getState();
    store.completeTask('load');
    store.completeTask('fire');
    store.logAction('first');
    store.logAction('second');

    const state = useOnboardStore.getState();
    expect(state.checklist.load).toBe(true);
    expect(state.checklist.fire).toBe(true);
    expect(state.checklist.bible).toBe(false);
    expect(state.actionLog.map((entry) => entry.text)).toEqual(['second', 'first']);
  });

  it('resetChecklist clears every task back to false', () => {
    const store = useOnboardStore.getState();
    store.completeTask('load');
    store.resetChecklist();
    expect(Object.values(useOnboardStore.getState().checklist).every((v) => v === false)).toBe(true);
  });
});
