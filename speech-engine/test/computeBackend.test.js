/**
 * speech-engine/test/computeBackend.test.js — GPU proof must never come from
 * failure, zero-device or CPU-fallback lines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectComputeBackendFromOutput, createBackendLogObserver } from '../computeBackend.js';

test('failure, zero-device and fallback lines never prove a GPU backend', () => {
  const failures = [
    'ggml_cuda_init: failed to initialize CUDA: unknown error',
    'ggml_cuda_init: failed to load CUDA shared library',
    'ggml_cuda_init: CUDA error: no CUDA-capable device is detected',
    'ggml_vulkan: 0 Vulkan devices found',
    'ggml_vulkan: Failed to find any Vulkan devices',
    'ggml_metal_init: couldn\'t create device (status: -1)',
    'ggml_metal_init: Metal is not available, falling back to CPU',
    'ggml_cuda_init: no CUDA devices found, using CPU fallback',
  ];
  for (const line of failures) {
    assert.equal(detectComputeBackendFromOutput(line), null, `must not claim GPU from: ${line}`);
  }

  const observer = createBackendLogObserver();
  assert.equal(
    observer.push('ggml_cuda_init: failed to initialize CUDA: unknown error\n' +
      'ggml_vulkan: 0 Vulkan devices found\n'),
    null,
    'streaming observer must not latch a GPU from failed init'
  );
  assert.equal(observer.backend(), null);
});

test('real successful ggml init lines prove their compute backend', () => {
  const successes = [
    ['ggml_cuda_init: found 1 CUDA devices:', 'cuda'],
    ['ggml_cuda_init: found 2 CUDA devices', 'cuda'],
    ['ggml_vulkan: Found 1 Vulkan devices:', 'vulkan'],
    ['ggml_metal_init: allocating', 'metal'],
    ['ggml_metal_init: found device: Apple M2', 'metal'],
  ];
  for (const [line, expected] of successes) {
    assert.equal(detectComputeBackendFromOutput(line), expected, line);
  }

  const observer = createBackendLogObserver();
  assert.equal(observer.push('ggml_cuda_init: failed to initialize CUDA: unknown error\n' +
    'ggml_vulkan: 0 Vulkan devices found\n' +
    'ggml_cuda_init: found 1 CUDA devices:\n'), 'cuda');
  assert.equal(observer.backend(), 'cuda');
});
