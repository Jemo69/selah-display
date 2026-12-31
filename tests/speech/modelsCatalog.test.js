/**
 * The catalog is a MIRROR of what upstream actually publishes. These tests exist
 * so a stale or invented entry cannot ship: a model the user selects and then
 * cannot download is worse than an option that was never offered.
 */
import { describe, it, expect } from 'vitest';
import catalog from '../../shared/speech/models.catalog.json';

/**
 * Every `ggml-*.bin` published by ggerganov/whisper.cpp, observed from the
 * Hugging Face blob listing. Regenerate with
 * `node scripts/refreshModelCatalog.mjs --write` when upstream changes — this
 * fixture is the gate that says "update it deliberately".
 */
const PUBLISHED_FILES = new Set([
  'ggml-base-q5_1.bin', 'ggml-base-q8_0.bin', 'ggml-base.bin',
  'ggml-base.en-q5_1.bin', 'ggml-base.en-q8_0.bin', 'ggml-base.en.bin',
  'ggml-large-v1.bin',
  'ggml-large-v2-q5_0.bin', 'ggml-large-v2-q8_0.bin', 'ggml-large-v2.bin',
  'ggml-large-v3-q5_0.bin', 'ggml-large-v3-turbo-q5_0.bin',
  'ggml-large-v3-turbo-q8_0.bin', 'ggml-large-v3-turbo.bin',
  'ggml-large-v3.bin',
  'ggml-medium-q5_0.bin', 'ggml-medium-q8_0.bin', 'ggml-medium.bin',
  'ggml-medium.en-q5_0.bin', 'ggml-medium.en-q8_0.bin', 'ggml-medium.en.bin',
  'ggml-small-q5_1.bin', 'ggml-small-q8_0.bin', 'ggml-small.bin',
  'ggml-small.en-q5_1.bin', 'ggml-small.en-q8_0.bin', 'ggml-small.en.bin',
  'ggml-tiny-q5_1.bin', 'ggml-tiny-q8_0.bin', 'ggml-tiny.bin',
  'ggml-tiny.en-q5_1.bin', 'ggml-tiny.en-q8_0.bin', 'ggml-tiny.en.bin',
]);

const models = catalog.models ?? catalog;

/**
 * SCOPE: these invariants describe the whisper.cpp catalog, because that is
 * what this file's hard-coded PUBLISHED_FILES list is.
 *
 * Phase 6 added a `sherpaonnx` provider row whose model is FOUR pinned ONNX
 * files at a Hugging Face revision, not a single `ggml-*.bin`. Applying
 * "fileName must be ggml-<id>.bin" to it is not a stricter test — it is a wrong
 * one, and it would fail a catalog row that is entirely correct.
 *
 * So the shape invariants below apply to `ggml` rows, and the sherpaonnx row is
 * covered by its own assertions further down: revision pinned, per-file
 * digests, and the darwin-x64 exclusion stated.
 */
const GGML_MODELS = models.filter((model) => model.format === 'ggml');
const ONNX_MODELS = models.filter((model) => model.format === 'onnx');

const required = [
  'id', 'displayName', 'providerId', 'format', 'params', 'downloadLabel',
  'downloadBytes', 'ramGb', 'languages', 'quantization', 'license', 'fileName',
  'url', 'sha1', 'sha256', 'verdict', 'tier',
];

describe('model catalog mirrors what is actually downloadable', () => {
  it('every ggml entry names a file upstream actually publishes', () => {
    // THE test. A typo, a quantisation that does not exist (there is no
    // small-q8_0 in some builds, no medium-q5_1 ever), or a model invented from
    // memory all fail here rather than 404-ing during a service.
    const unknown = GGML_MODELS
      .map((m) => m.fileName)
      .filter((fileName) => !PUBLISHED_FILES.has(fileName));
    expect(unknown, 'these entries reference a file that is not published').toEqual([]);
  });

  it('every entry carries every field the downloader and UI read', () => {
    for (const model of models) {
      for (const field of required) {
        expect(model, `${model.id} is missing ${field}`).toHaveProperty(field);
      }
      expect(typeof model.downloadBytes, model.id).toBe('number');
      expect(model.downloadBytes, model.id).toBeGreaterThan(0);
      expect(model.ramGb, model.id).toBeGreaterThan(0);
      expect(model.verdict.trim().length, `${model.id} needs a real verdict`).toBeGreaterThan(10);
    }
  });

  it('the file name, the id and the download URL agree', () => {
    for (const model of GGML_MODELS) {
      expect(model.fileName, model.id).toBe(`ggml-${model.id}.bin`);
      expect(model.url.endsWith(`/${model.fileName}`), `${model.id} url points elsewhere`).toBe(true);
    }
  });

  it('an onnx entry pins a revision and every file digest', () => {
    // The ONNX equivalent of the test above. An unpinned revision drifts under
    // you, and an unpinned file means a partial download that still parses can
    // produce confident nonsense at 2am before a service.
    for (const model of ONNX_MODELS) {
      expect(model.revision, `${model.id} must pin a revision`).toBeTruthy();
      expect(model.url, `${model.id} url must carry the revision`).toContain(model.revision);
      expect(Array.isArray(model.files), `${model.id} must list its files`).toBe(true);
      expect(model.files.length, `${model.id} lists no files`).toBeGreaterThan(0);
      for (const file of model.files) {
        expect(file.file, `${model.id} file entry needs a name`).toBeTruthy();
        expect(file.sha256, `${model.id}/${file.file} has no digest`).toMatch(/^[a-f0-9]{64}$/);
      }
    }
  });

  it('an onnx entry states the platforms it cannot run on', () => {
    // sherpa-onnx does not build for darwin-x64. A row offering a download
    // that cannot work is worse than a row that says so up front.
    for (const model of ONNX_MODELS) {
      expect(model.unsupportedPlatforms, `${model.id} must state its exclusions`).toBeTruthy();
      expect(Object.keys(model.unsupportedPlatforms).length).toBeGreaterThan(0);
    }
  });

  it('ids are unique', () => {
    const ids = models.map((m) => m.id);
    expect(new Set(ids).size, 'duplicate model id').toBe(ids.length);
  });

  it('large-v3 is still the default — capable hardware is the stated target', () => {
    // Deliberate (plan 8.3): the default is the BEST model, not the smallest.
    // Silently re-ranking this to "tiny, it's faster to download" is exactly
    // the change that would need arguing for.
    expect(catalog.defaultModelId).toBe('large-v3');
    const flagged = models.filter((m) => m.default);
    expect(flagged.map((m) => m.id)).toEqual(['large-v3']);
  });

  it('languages are honest — an .en model never claims to be multilingual', () => {
    for (const model of GGML_MODELS) {
      if (model.id.includes('.en')) {
        expect(model.languages, `${model.id} is an English-only model`).toBe('english');
      } else {
        expect(model.languages, `${model.id} should be multilingual`).toBe('multilingual');
      }
    }
  });

  it('an onnx entry says how many languages it really covers', () => {
    // Phase 3 made this feature multilingual, so a provider's reach is the
    // reason to choose it. A vague "multilingual" would be true of everything
    // and therefore useless for picking between providers.
    for (const model of ONNX_MODELS) {
      expect(model.languages, `${model.id} must state its reach`).toMatch(/multilingual \(\d+\)/);
    }
  });

  it('offers a small option for BOTH English and non-English services', () => {
    // The gap this expansion closed: before it, every small model was .en, so a
    // non-English church had no cheap option at all.
    const small = models.filter((m) => m.downloadBytes < 500e6);
    expect(small.some((m) => m.languages === 'multilingual')).toBe(true);
    expect(small.some((m) => m.languages === 'english')).toBe(true);
  });

  it('every row pins a real published sha256, with no invented digest', () => {
    // All 29 ggml rows were verified against the Hugging Face API's published
    // LFS oid sha256 + exact byte size at commit
    // 5359861c739e955e79d9a303bcbc70fb988958b1; the sherpaonnx row pins its
    // published per-file digests.
    expect(catalog.digestsPinned).toBe(true);
    for (const model of models) {
      expect(model.sha256, `${model.id} has no pinned sha256`).toMatch(/^[0-9a-f]{64}$/);
      expect(model.sha1).toBeNull();
    }
    expect(catalog.digestSource).toContain('5359861c739e955e79d9a303bcbc70fb988958b1');
  });

  it('declares the real whispercpp capabilities instead of promising unsupported lanes', () => {
    const whispercpp = catalog.providers.find((provider) => provider.id === 'whispercpp');
    expect(whispercpp.wordTimestamps).toBe(false);
    expect(whispercpp.biasSupport).toBe(false);
    expect(whispercpp.description).toMatch(/macOS/i);
    expect(whispercpp.description).toMatch(/b5454/);
    expect(whispercpp.description).toMatch(/no prebuilt CLI/i);
  });

  it('states the real per-platform alternatives for OS on-device', () => {
    const osondevice = catalog.providers.find((provider) => provider.id === 'osondevice');
    expect(osondevice.description).toMatch(/Linux uses whisper\.cpp/i);
    expect(osondevice.description).toMatch(/macOS currently uses cloud, network, or Practice/i);
    expect(osondevice.description).not.toMatch(/Linux and macOS use whisper\.cpp/i);
  });

  it('pins the exact upstream silero_vad.onnx digest', () => {
    // Verified by downloading the published silero_vad.onnx from vadUrl and
    // hashing its 643854 bytes: sha256 is
    // 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6.
    const onnx = ONNX_MODELS[0];
    expect(onnx.vadUrl).toBe(
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx'
    );
    expect(onnx.vadSha256).toBe(
      '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6'
    );
  });

  it('sizes are the real published byte counts, not rounded placeholders', () => {
    for (const model of models) {
      expect(model.downloadBytes, `${model.id} looks rounded`).not.toBe(
        Math.round(model.downloadBytes / 1e7) * 1e7
      );
      expect(model.downloadLabel, model.id).toMatch(/^\d+(\.\d+)? (MiB|GiB)$/);
    }
  });

  it('carries no weights — metadata only (invariant 1)', () => {
    // NOT "no 64-char hex string": a legitimate sha256 digest IS 64 hex chars,
    // and asserting their absence would forbid pinning digests at all. The rule
    // that matters is the plan's own — no field may carry anything whose value
    // is large enough to be a model. So assert the whole catalog is text-sized,
    // which is the property that would break if weights were ever inlined.
    const bytes = Buffer.byteLength(JSON.stringify(catalog));
    expect(bytes, 'the catalog is metadata, not weights').toBeLessThan(64 * 1024);
    for (const model of models) {
      for (const [field, value] of Object.entries(model)) {
        expect(
          typeof value === 'string' ? Buffer.byteLength(value) : 0,
          `${model.id}.${field} is too large to be metadata`
        ).toBeLessThan(1024);
      }
    }
  });
});
