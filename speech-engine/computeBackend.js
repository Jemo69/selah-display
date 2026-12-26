/**
 * speech-engine/computeBackend.js — provider identity vs verified compute backend.
 *
 * `engine.backend` is the engine PROVIDER name (`whispercpp`, `cloud-openai`,
 * `fake`, ...). `src/speech/engineTruth.js` and the v1 health contract key off
 * that string. `shared/speech/modelSelection.js` and `src/speech/modelGuidance.js`
 * instead ask a different question: "which COMPUTE backend actually ran —
 * cuda/metal/vulkan or cpu?" Passing the provider name into that question made
 * every real benchmark row unknown, so auto-selection rejected them all.
 *
 * These rules keep the two ideas apart without ever spoofing acceleration:
 *   - an environment variable is a DECLARATION, never proof;
 *   - a GPU backend is reported ONLY when the runtime binary's own output
 *     showed a known backend-init line during a successful run;
 *   - without such evidence the compute backend is honestly `cpu`.
 */

export const COMPUTE_BACKENDS = Object.freeze(['cpu', 'cuda', 'metal', 'vulkan']);

/**
 * Failure, zero-device and fallback lines must never be read as GPU proof.
 * whisper.cpp prints `ggml_cuda_init: failed ...` and `ggml_vulkan: 0 Vulkan
 * devices found` on its way back to CPU — both start with a recognized prefix.
 */
const FAILURE_MARKER = /\b(?:failed|failure|error|unable|cannot|couldn't|not available|fall(?:ing)? back|0\s+\w+\s+devices?|no\s+\w+\s+devices?)\b/i;

/** Known whisper.cpp ggml SUCCESS initialization lines (ASCII markers, never transcript text). */
const GPU_MARKERS = Object.freeze([
  [/^ggml_cuda_init:\s*found\s+[1-9]\d*\s+CUDA\s+devices?\b/i, 'cuda'],
  [/^ggml_metal_init:\s*(?:allocating|found device|recommendedMaxWorkingSetSize)\b/i, 'metal'],
  [/^ggml_vulkan:\s*Found\s+[1-9]\d*\s+Vulkan\s+devices?\b/i, 'vulkan'],
]);

/** Normalize a compute backend word, or null when it is not one. */
export function normalizeComputeBackend(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return COMPUTE_BACKENDS.includes(normalized) ? normalized : null;
}

/** Extract a GPU backend from one line of binary output, or null. */
export function detectComputeBackendFromOutput(text) {
  if (typeof text !== 'string' || !text) return null;
  const line = text.trim();
  if (FAILURE_MARKER.test(line)) return null;
  for (const [pattern, backend] of GPU_MARKERS) {
    if (pattern.test(line)) return backend;
  }
  return null;
}

/**
 * Incremental observer for a child process's stdout/stderr. Retains only the
 * truncated tail of one incomplete line; every other byte is discarded, so no
 * decoded speech can be logged, buffered, or emitted through this path.
 */
export function createBackendLogObserver() {
  let partial = '';
  let detected = null;
  return {
    push(chunk) {
      if (detected) return detected;
      const lines = (partial + String(chunk ?? '')).split(/\r?\n/);
      partial = (lines.pop() ?? '').slice(-256);
      for (const line of lines) {
        detected = detectComputeBackendFromOutput(line);
        if (detected) return detected;
      }
      return null;
    },
    backend() {
      return detected;
    },
  };
}

/**
 * Compute backend for a benchmark row. `engine.backend` is consulted only when
 * it is literally a compute backend word (test stubs); a provider name never
 * masquerades as GPU evidence.
 */
export function computeBackendOf(engine) {
  const candidates = [
    engine?.computeBackend,
    typeof engine?.health === 'function' ? engine.health()?.computeBackend : null,
    engine?.backend,
  ];
  for (const value of candidates) {
    const normalized = normalizeComputeBackend(value);
    if (normalized) return normalized;
  }
  return 'cpu';
}
