import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDragAndDrop } from '../LyricDisplayApp/useDragAndDrop';

const dropEvent = (files) => {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files } });
  return event;
};

const renderDrop = (overrides = {}) => {
  const handleMultipleFileUpload = vi.fn(async () => true);
  const loadSetlist = vi.fn(async () => true);
  const showToast = vi.fn();
  const hook = renderHook(() => useDragAndDrop({
    handleMultipleFileUpload,
    loadSetlist,
    showToast,
    ...overrides,
  }));
  return { ...hook, handleMultipleFileUpload, loadSetlist, showToast };
};

const drop = async (hook, files) => {
  await act(async () => {
    await hook.result.current.handleDrop(dropEvent(files));
  });
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useDragAndDrop', () => {
  it('sends one dropped lyrics file to the setlist, not to the stage loader', async () => {
    const hook = renderDrop();
    const file = { name: 'Amazing Grace.txt' };

    await drop(hook, [file]);

    expect(hook.handleMultipleFileUpload).toHaveBeenCalledWith([file]);
    expect(hook.loadSetlist).not.toHaveBeenCalled();
  });

  it('sends several dropped lyrics files through the same setlist path', async () => {
    const hook = renderDrop();
    const files = [{ name: 'Amazing Grace.txt' }, { name: 'Guide Me.lrc' }];

    await drop(hook, files);

    expect(hook.handleMultipleFileUpload).toHaveBeenCalledWith(files);
  });

  it('opens a dropped setlist file and adds no lyrics', async () => {
    const hook = renderDrop();
    const setlist = { name: 'Sunday.ldset' };

    await drop(hook, [setlist]);

    expect(hook.loadSetlist).toHaveBeenCalledWith(setlist);
    expect(hook.handleMultipleFileUpload).not.toHaveBeenCalled();
  });

  it('refuses files it cannot read as lyrics or a setlist', async () => {
    const hook = renderDrop();

    await drop(hook, [{ name: 'poster.png' }]);

    expect(hook.handleMultipleFileUpload).not.toHaveBeenCalled();
    expect(hook.loadSetlist).not.toHaveBeenCalled();
    expect(hook.showToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'No valid files' }));
  });
});
