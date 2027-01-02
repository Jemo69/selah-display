import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routePickedFile } from '../LyricDisplayApp/routePickedFile';

const file = (name, text = 'Amazing grace how sweet the sound') => ({
  name,
  text: async () => text,
});

const setup = () => ({
  loadSetlist: vi.fn(async () => {}),
  addFiles: vi.fn(async () => true),
  showToast: vi.fn(),
});

const run = (deps, picked) => routePickedFile(picked, deps);

describe('routePickedFile — what a picked file becomes', () => {
  let onScheduleFile;
  let deps;

  beforeEach(() => {
    onScheduleFile = vi.fn();
    window.addEventListener('schedule-file-load', onScheduleFile);
    deps = setup();
  });

  afterEach(() => {
    window.removeEventListener('schedule-file-load', onScheduleFile);
    vi.clearAllMocks();
  });

  it('loads a saved setlist and adds nothing to it', async () => {
    const picked = file('Sunday.ldset', '{}');

    await expect(run(deps, picked)).resolves.toBe('setlist');

    expect(deps.loadSetlist).toHaveBeenCalledWith(picked);
    expect(deps.addFiles).not.toHaveBeenCalled();
    expect(onScheduleFile).not.toHaveBeenCalled();
  });

  it('hands a run-sheet to the scheduler instead of the setlist', async () => {
    const picked = file('Plan.ldsch', JSON.stringify({ name: 'Sunday', items: [{ title: 'Opening' }] }));

    await expect(run(deps, picked)).resolves.toBe('schedule');

    expect(onScheduleFile).toHaveBeenCalledTimes(1);
    expect(onScheduleFile.mock.calls[0][0].detail.parsed.ok).toBe(true);
    expect(deps.addFiles).not.toHaveBeenCalled();
    expect(deps.loadSetlist).not.toHaveBeenCalled();
  });

  it('reports a run-sheet it cannot parse without adding anything', async () => {
    const picked = file('Plan.ldsch', 'not json at all');

    await expect(run(deps, picked)).resolves.toBe('schedule');

    expect(onScheduleFile).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Run-sheet not loaded',
      variant: 'error',
    }));
    expect(deps.addFiles).not.toHaveBeenCalled();
  });

  it('reports a run-sheet it cannot read without adding anything', async () => {
    const picked = { name: 'Plan.ldsch', text: async () => { throw new Error('EIO'); } };

    await expect(run(deps, picked)).resolves.toBe('schedule');

    expect(onScheduleFile).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Run-sheet not loaded',
      message: 'Could not read that .ldsch file.',
    }));
    expect(deps.addFiles).not.toHaveBeenCalled();
  });

  // The seam this PR changed: a picked lyrics file goes to the setlist path.
  it('sends a lyrics file to the setlist path, never the stage loader', async () => {
    const picked = file('Amazing Grace.txt');

    await expect(run(deps, picked)).resolves.toBe('add');

    expect(deps.addFiles).toHaveBeenCalledWith([picked]);
    expect(deps.loadSetlist).not.toHaveBeenCalled();
    expect(deps.showToast).not.toHaveBeenCalled();
  });
});
