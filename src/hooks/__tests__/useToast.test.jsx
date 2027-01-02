import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useToast from '../useToast';
import { ToastProvider } from '../../components/toast/ToastProvider';

const wrapper = ({ children }) => (
  <ToastProvider isDark={false}>{children}</ToastProvider>
);

// useElectronListeners keys IPC listener registration on functions that
// ultimately depend on showToast, so a fresh closure per render would tear
// down and re-register the OS file-open and error listeners on every
// control-panel render.
describe('useToast identity', () => {
  it('keeps showToast stable across rerenders while the provider is unchanged', () => {
    const { result, rerender } = renderHook(() => useToast(), { wrapper });
    const first = result.current.showToast;

    rerender();

    expect(result.current.showToast).toBe(first);
  });

  it('rebuilds showToast only when the provider hands it a new show', () => {
    const { result } = renderHook(() => useToast(), { wrapper });
    const first = result.current.showToast;

    act(() => {
      result.current.toggleMute();
    });

    expect(result.current.showToast).not.toBe(first);
  });
});
