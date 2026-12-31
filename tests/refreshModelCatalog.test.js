// @vitest-environment node
/**
 * tests/refreshModelCatalog.test.js — offline coverage for the catalog
 * generator's pure helpers (importing the script must not hit the network):
 *   - ramFor's conservative fallback and floor;
 *   - vanishedRowReport's row diff and report line;
 *   - refreshCatalog with an injected fetch + temp catalog.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ramFor,
  vanishedRowReport,
  refreshCatalog,
  SHA256_RE,
} from '../scripts/refreshModelCatalog.mjs';

describe('refreshModelCatalog pure helpers', () => {
  it('uses a finite conservative fallback for unknown families and a 0.1 GB floor', () => {
    expect(ramFor({ family: 'some-future-family', quantization: 'f16' })).toBe(2.6);
    expect(ramFor({ family: 'some-future-family', quantization: 'q8_0' })).toBe(1.2);
    expect(ramFor({ family: 'tiny', quantization: 'q5_1' })).toBe(0.1);
    expect(ramFor({ family: 'large-v3', quantization: 'f16' })).toBe(4.7);
    expect(ramFor({ family: 'large-v3-turbo', quantization: 'q8_0' })).toBe(0.8);
    for (const family of ['tiny', 'base', 'small', 'medium', 'large-v3', 'future']) {
      for (const quantization of ['f16', 'q8_0', 'q5_0', 'q5_1', 'unknown']) {
        expect(Number.isFinite(ramFor({ family, quantization })), `${family}/${quantization}`).toBe(true);
      }
    }
  });

  it('reports vanished rows by id without fabricating a diff when nothing vanished', () => {
    const existing = [
      { id: 'large-v2', fileName: 'ggml-large-v2.bin' },
      { id: 'tiny.en', fileName: 'ggml-tiny.en.bin' },
      { id: 'sherpa-onnx', fileName: 'sherpa.onnx' },
    ];
    const kept = [existing[1], existing[2]];
    expect(vanishedRowReport(existing, kept)).toEqual({
      count: 1,
      ids: ['large-v2'],
      line: 'vanished           : 1 — large-v2',
    });
    expect(vanishedRowReport(existing, existing)).toEqual({
      count: 0,
      ids: [],
      line: 'vanished           : 0',
    });
  });

  it('refreshes an injected catalog offline with vanished rows in the report', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-catalog-'));
    const catalogPath = path.join(dir, 'models.catalog.json');
    const sha = 'a'.repeat(64);
    const commit = 'b'.repeat(40);
    const existing = {
      defaultModelId: 'tiny.en',
      digestSource: `upstream (commit ${commit})`,
      models: [
        { id: 'large-v2', fileName: 'ggml-large-v2.bin', sha256: sha, downloadBytes: 100 },
        { id: 'tiny.en', fileName: 'ggml-tiny.en.bin', sha256: sha, downloadBytes: 100 },
      ],
    };
    fs.writeFileSync(catalogPath, JSON.stringify(existing));
    const logs = [];
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        sha: commit,
        siblings: [
          // large-v2 is deliberately skipped as superseded; tiny.en is kept.
          { rfilename: 'ggml-large-v2.bin', size: 110, lfs: { sha256: sha } },
          { rfilename: 'ggml-tiny.en.bin', size: 100, lfs: { sha256: sha } },
        ],
      }),
    });

    const result = await refreshCatalog({ fetchImpl, catalogPath, write: true, log: (line) => logs.push(line) });
    expect(result.vanished.ids).toEqual(['large-v2']);
    expect(logs).toContain(result.vanished.line);
    expect(SHA256_RE.test(result.next.models[0].sha256)).toBe(true);
    expect(result.next.digestsPinned).toBe(true);
    expect(JSON.parse(fs.readFileSync(catalogPath, 'utf8')).models.map((m) => m.id)).toEqual(['tiny.en']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
