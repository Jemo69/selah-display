/**
 * One-off generator: rebuild shared/speech/models.catalog.json from the real
 * published Hugging Face blob list for ggerganov/whisper.cpp.
 *
 * WHY A GENERATOR RATHER THAN HAND-EDITED JSON: the catalog is a mirror of an
 * upstream list. Hand-editing it is how entries drift out of sync with what is
 * actually downloadable, and an entry that 404s is worse than a missing option.
 * Run this to refresh; commit the result.
 *
 * NOT A NEW DEPENDENCY — it uses global fetch, which Node 18+ ships.
 *
 *   node scripts/refreshModelCatalog.mjs           # print a report, write nothing
 *   node scripts/refreshModelCatalog.mjs --write   # rewrite the catalog
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG = path.join(HERE, '..', 'shared', 'speech', 'models.catalog.json');
const UPSTREAM = 'https://huggingface.co/api/models/ggerganov/whisper.cpp?blobs=true';

/** Published parameter counts, from the upstream model names. */
const PARAMS = {
  tiny: '39M',
  base: '74M',
  small: '244M',
  medium: '769M',
  'large-v3-turbo': '809M',
  'large-v3': '1.55B',
  'large-v2': '1.55B',
  'large-v1': '1.55B',
};

const Q_LABEL = {
  f16: 'f16 (full precision)',
  q8_0: 'q8_0',
  q5_0: 'q5_0',
  q5_1: 'q5_1',
};

/**
 * Split a file name into { family, englishOnly, quantization }.
 * ggml-large-v3-turbo-q8_0 -> { family: large-v3-turbo, en: false, q: q8_0 }
 * ggml-base.en-q5_1       -> { family: base,       en: true,  q: q5_1 }
 */
export function parseFileName(fileName) {
  const id = fileName.replace(/^ggml-/, '').replace(/\.bin$/, '');
  const qMatch = id.match(/-(q8_0|q5_0|q5_1)$/);
  const quantization = qMatch ? qMatch[1] : 'f16';
  const stem = qMatch ? id.slice(0, -qMatch[0].length) : id;
  const englishOnly = stem.includes('.en');
  const family = englishOnly ? stem.replace(/\.en$/, '') : stem;
  return { id, family, englishOnly, quantization };
}

/**
 * What each model is FOR, and what choosing it costs. Grouped by family so the
 * tiers read as a ladder an operator can reason about rather than a flat list.
 * Written per family, not per file: base-q5_1 and base-q8_0 are the same trade
 * at different sizes, and saying so is more useful than two near-identical
 * sentences.
 */
export function verdictFor({ family, englishOnly, quantization }) {
  const lang = englishOnly ? 'English only.' : 'Multilingual.';
  const q = quantization === 'f16' ? '' : ` at ${Q_LABEL[quantization]}`;
  switch (family) {
    case 'large-v3':
      return `THE DEFAULT. Best accuracy in the catalog${q}. Worth it on capable hardware.`;
    case 'large-v3-turbo':
      return `The speed pick${q}. Best accuracy per second; close to large-v3 in quality.`;
    case 'medium':
      return englishOnly
        ? `English-only sensible pick${q}. Rarely better than large-v3-turbo, at a fraction of the size.`
        : `Multilingual workhorse${q} for a machine that cannot hold large-v3 in RAM.`;
    case 'small':
      return `For weak machines${q}. Audible accuracy loss on accents and reverb.`;
    case 'base':
      return `Light and quick${q}. Reference detection and short segments; not for a whole sermon.`;
    case 'tiny':
      return `Emergency floor only${q}. Not usable for live sermon transcription. Listed for completeness.`;
    default:
      return `${family}${q}. ${lang}`;
  }
}

export function tierFor({ family, quantization }) {
  if (family === 'large-v3') return 'flagship';
  if (family === 'large-v3-turbo') return 'fast';
  if (family === 'medium') return 'balanced';
  if (family === 'small') return 'weak';
  return 'floor';
}

/**
 * Inference memory, in GB, at default settings. These are the upstream figures
 * the plan tabulated; quantised models drop below them. Approximate by nature
 * — the plan calls them "the upstream inference-memory figure", not guarantees.
 */
export function ramFor({ family, quantization }) {
  // Conservative fallback so an unknown future family never emits NaN.
  const base =
    { 'large-v3': 4.7, 'large-v3-turbo': 1.7, medium: 2.6, small: 1.0, base: 0.5, tiny: 0.1 }[
      family
    ] ?? 2.6;
  const factor = { f16: 1, q8_0: 0.48, q5_0: 0.34, q5_1: 0.42 }[quantization] ?? 1;
  // Floor at 0.1 GB: the tiny family at q5_1 rounds to 0.0 otherwise, and a
  // "RAM: 0 GB" row reads as a bug rather than as "very small".
  return Math.max(0.1, Number((base * factor).toFixed(1)));
}

export function labelFor(bytes) {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(2)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Pure report of catalog rows that disappeared from the refreshed set. */
export function vanishedRowReport(existingModels = [], keptModels = []) {
  const keptNames = new Set(keptModels.map((m) => m.fileName));
  const ids = (existingModels ?? [])
    .filter((m) => !keptNames.has(m.fileName))
    .map((m) => m.id);
  return {
    count: ids.length,
    ids,
    line: `vanished           : ${ids.length}${ids.length ? ` — ${ids.join(', ')}` : ''}`,
  };
}

async function fetchPublished(fetchImpl = fetch) {
  const response = await fetchImpl(UPSTREAM);
  if (!response.ok) throw new Error(`upstream listing failed: HTTP ${response.status}`);
  const data = await response.json();
  const sha = typeof data.sha === 'string' && /^[0-9a-f]{40}$/.test(data.sha) ? data.sha : null;
  const published = (data.siblings ?? [])
    .filter((s) => /^ggml-.*\.bin$/.test(s.rfilename ?? ''))
    .map((s) => ({
      fileName: s.rfilename,
      bytes: s.size,
      sha256: typeof s.lfs?.sha256 === 'string' ? s.lfs.sha256.toLowerCase() : null,
    }))
    .filter((entry) => typeof entry.bytes === 'number' && entry.bytes > 0)
    .sort((a, b) => a.bytes - b.bytes);
  return { sha, published };
}

/**
 * Refresh the catalog from the published upstream blob list. Pure apart from
 * the injected fetch / file access, so it is unit-testable offline.
 */
export async function refreshCatalog({
  fetchImpl = fetch,
  catalogPath = CATALOG,
  write = false,
  log = console.log,
} = {}) {
  const { sha: commit, published } = await fetchPublished(fetchImpl);
  const existing = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const byFile = new Map((existing.models ?? []).map((m) => [m.fileName, m]));
  const publishedNames = new Set(published.map((entry) => entry.fileName));

  /**
   * Superseded large-v1 / large-v2 are deliberately NOT mirrored. large-v3 is
   * better on both axes that matter (accuracy, and turbo as the fast option), so
   * offering a 3 GB download that is worse in every way a user could choose is
   * padding the picker, not serving it.
   */
  const SKIP_FAMILIES = new Set(['large-v1', 'large-v2']);

  // This script mirrors the whisper.cpp ggml rows; other providers' rows (e.g.
  // sherpaonnx / nemotron-3.5-streaming-int8) are preserved verbatim.
  const nonUpstream = (existing.models ?? []).filter(
  (m) => !publishedNames.has(m.fileName) && m.format !== 'ggml'
  );
  const kept = [...nonUpstream];
  const added = [];
  const corrected = [];
  const dropped = [];
  const digestCorrected = [];

  for (const { fileName, bytes, sha256: upstreamSha256 } of published) {
  const parsed = parseFileName(fileName);
  if (SKIP_FAMILIES.has(parsed.family)) {
    dropped.push(`${parsed.id} (superseded by large-v3)`);
    continue;
  }
  // Never emit an unverified digest: a missing upstream sha256 leaves the
  // prior pinned value intact, and the final gate refuses digestsPinned:true
  // if any row still lacks a 64-hex sha256.
  const safeSha256 = SHA256_RE.test(upstreamSha256 ?? '') ? upstreamSha256 : null;
  const prior = byFile.get(fileName);
  if (prior) {
    const next = {
      ...prior,
      downloadBytes: bytes,
      downloadLabel: labelFor(bytes),
      ramGb: ramFor(parsed),
      params: PARAMS[parsed.family] ?? prior.params,
      quantization: parsed.quantization,
      verdict: prior.verdict,
      ...(safeSha256 ? { sha256: safeSha256 } : {}),
    };
    if (prior.downloadBytes !== bytes) {
      corrected.push(`${prior.id}: ${prior.downloadBytes} -> ${bytes} bytes`);
    }
    if (safeSha256 && prior.sha256 !== safeSha256) {
      digestCorrected.push(`${prior.id}: ${prior.sha256} -> ${safeSha256}`);
    }
    kept.push(next);
  } else {
    added.push(parsed.id);
    kept.push({
      id: parsed.id,
      displayName: parsed.id
        .replace(/-/g, ' ')
        .replace(/\bq(\d)_\d\b/, 'q$1')
        .replace(/\b(\w+)\b/g, (w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)),
      providerId: 'whispercpp',
      format: 'ggml',
      params: PARAMS[parsed.family] ?? 'unknown',
      downloadLabel: labelFor(bytes),
      downloadBytes: bytes,
      ramGb: ramFor(parsed),
      languages: parsed.englishOnly ? 'english' : 'multilingual',
      quantization: parsed.quantization,
      license: 'MIT',
      fileName,
      url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${fileName}`,
      sha1: null,
      sha256: safeSha256,
      verdict: verdictFor(parsed),
      tier: tierFor(parsed),
      ...(parsed.id === existing.defaultModelId ? { default: true } : {}),
    });
  }
  }

  // The default must keep its `default` flag even if the row was rebuilt.
  const defaultRow = kept.find((m) => m.id === existing.defaultModelId);
  if (defaultRow && !defaultRow.default) defaultRow.default = true;

  const missingDigests = kept.filter((m) => !SHA256_RE.test(m.sha256 ?? '')).map((m) => m.id);
  const digestsPinned = missingDigests.length === 0;
  const existingCommit = /commit ([0-9a-f]{40})/.exec(existing.digestSource ?? '')?.[1] ?? null;
  const pinnedCommit = commit ?? existingCommit;
  const candidateCommit = commit ?? existingCommit;
  if (!candidateCommit) {
  throw new Error('cannot pin digestSource without an upstream commit sha');
  }

  const next = {
  ...existing,
  catalogVersion: '2.0.0',
  generated: 'refreshModelCatalog.mjs — mirrors the published upstream blob list',
  digestSource: `${UPSTREAM} (commit ${candidateCommit})`,
  digestNote:
    'Every row pins a real sha256: the ggml rows use the git-lfs object id (sha256 of file content) ' +
    `published by the Hugging Face API at commit ${candidateCommit}, with exact matching byte sizes; ` +
    'the sherpaonnx row pins its published per-file digests. sha1 stays null because the API exposes ' +
    'git blob ids for LFS pointers, not content sha1.',
  sizeNote:
    'downloadBytes are the exact published Hugging Face blob sizes, not rounded figures. ' +
    'ramGb is the upstream inference-memory estimate at default settings and is approximate by nature.',
  digestsPinned,
  models: kept,
  };

  const vanished = vanishedRowReport(existing.models ?? [], kept);
  log(`published upstream : ${published.length}`);
  log(`catalog entries    : ${kept.length} (${nonUpstream.length} preserved non-upstream)`);
  log(`added              : ${added.length}${added.length ? ` — ${added.join(', ')}` : ''}`);
  log(`size corrected     : ${corrected.length}`);
  log(`digest corrected   : ${digestCorrected.length}`);
  log(`dropped            : ${dropped.length}${dropped.length ? ` — ${dropped.join(', ')}` : ''}`);
  log(vanished.line);
  log(`default            : ${defaultRow?.id} (${defaultRow ? 'flagged default' : 'MISSING!'})`);
  log(`commit pinned      : ${pinnedCommit}`);

  if (!digestsPinned) {
    throw new Error(`refusing to emit digestsPinned:true — missing sha256 for: ${missingDigests.join(', ')}`);
  }

  if (write) {
    fs.writeFileSync(catalogPath, `${JSON.stringify(next, null, 2)}\n`);
    log(`\nwrote ${path.relative(process.cwd(), catalogPath)}`);
  } else {
    log('\n(dry run — pass --write to rewrite the catalog)');
  }
  return { next, vanished, added, corrected, digestCorrected, dropped, missingDigests };
}

// Only fetch / touch the real catalog when executed directly; importing the
// helpers below for tests must never hit the network.
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  await refreshCatalog({ write: process.argv.includes('--write') });
}
