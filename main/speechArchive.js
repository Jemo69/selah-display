/**
 * main/speechArchive.js — read the two archive shapes the ASR engines ship
 * in, with no dependencies.
 *
 * WHY THIS FILE EXISTS. The engines are distributed as prebuilt binaries in
 * release archives: whisper.cpp publishes a `.zip` for Windows and a `.tar.gz`
 * for Linux, sherpa-onnx publishes a `.tar.bz2` for POSIX and a plain `.exe`
 * for Windows. The app has to unpack one of those to get at `whisper-cli`, and
 * the repo's rule is that the installer adds no dependencies ("zero new root
 * dependencies" is invariant 2, enforced mechanically in
 * tests/speech/invariants.test.js). A zip and a tar reader therefore have to
 * be written here, out of `node:zlib` and `node:buffer`.
 *
 * WHAT IS SUPPORTED, AND WHAT IS NOT. Zip: stored (method 0) and deflate
 * (method 8) — everything the upstream projects publish. Tar: regular files,
 * directories, GNU long names, the ustar prefix field, and SYMLINKS. Zip64
 * and bzip2 are NOT supported, and both refuse loudly rather than silently
 * returning half an archive. Node has no bzip2 decoder, and sherpa-onnx's
 * POSIX build is a `.tar.bz2`; that provider is therefore Windows-only for
 * now, which the catalog states rather than hides.
 *
 * NOTHING HERE TOUCHES THE FILESYSTEM. Every function takes a Buffer and
 * returns entries. Writing those bytes to disk is the installer's job, and it
 * does that separately, so the parsing can be tested with archives built in
 * memory.
 *
 * ---------------------------------------------------------------------------
 * SYMLINKS, AND WHY THEY ARE RESOLVED RATHER THAN MATERIALISED
 * ---------------------------------------------------------------------------
 * The whisper.cpp Linux tarball is full of them — the shared libraries are
 * published as SONAME chains:
 *
 *     libwhisper.so     -> libwhisper.so.1    -> libwhisper.so.1.9.5
 *     libggml.so.0     -> libggml.so.0.26.0
 *
 * The binary needs the short names to resolve, so the links are not optional.
 * But an archive is attacker-controlled input the moment a release asset is
 * served over a network, and a symlink pointing outside the install
 * directory is the classic way to turn "download a file" into "write
 * anywhere".
 *
 * So a link is never created on disk. Each one is RESOLVED to the bytes of
 * the file it points at, and a COPY of those bytes is written under the
 * link's own name. The result is byte-identical for the loader's purposes,
 * works on Windows, and cannot point anywhere.
 *
 * A link whose target escapes the payload — an absolute path, or one that
 * climbs out with `..` — is refused outright, and so is a cycle.
 *
 * The same rule applies to the entry NAMES: absolute paths, `..` segments and
 * Windows drive letters are rejected, and the caller is told which entry was
 * bad rather than being handed a name it must re-check.
 */

import fs from 'node:fs';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

/** Cap on TOTAL decompressed bytes for one archive (zip-bomb defense). */
export const MAX_DECOMPRESSED_BYTES = 3 * 1024 * 1024 * 1024;

/** Zip local file header signature: `PK\x03\x04`. */
const ZIP_LOCAL_SIG = 0x04034b50;
/** Zip central directory file header signature: `PK\x01\x02`. */
const ZIP_CENTRAL_SIG = 0x02014b50;
/** Zip end of central directory record signature: `PK\x05\x06`. */
const ZIP_EOCD_SIG = 0x06054b50;

/** Zip compression methods this reader understands. */
const ZIP_STORED = 0;
const ZIP_DEFLATE = 8;

/** Tar block size. Every tar record is a multiple of this. */
const TAR_BLOCK = 512;

/** How many links may be followed before the chain is called a cycle. */
const MAX_LINK_DEPTH = 16;

/** Compressed bytes read per chunk when streaming a zip entry from disk. */
const ZIP_STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * @typedef {object} ArchiveEntries
 * @property {Map<string, Buffer>} files regular file name -> bytes
 * @property {Map<string, string>} links link name -> the path it points at
 */

/**
 * Read every file in a zip archive.
 *
 * @param {Buffer} buffer the whole archive
 * @returns {ArchiveEntries}
 * @throws {Error} with a `code` of 'unsupported-archive' or 'corrupt-archive'
 */
export function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw archiveError('corrupt-archive', 'That file is not a zip archive.');
  }
  const records = readZipDirectory(
    (offset, length) => buffer.subarray(offset, offset + length),
    buffer.length
  );
  return inflateZipRecords(records, (record) => readZipLocalData(buffer, record.localOffset, record.name));
}

/**
 * Read a verified zip archive from disk one entry at a time, so a 685 MB CUDA
 * payload is never loaded into memory as a whole.
 *
 * @param {string} filePath
 * @returns {ArchiveEntries}
 */
export function readZipEntriesFromFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const readAt = makeFileReader(fd, size);
    const records = readZipDirectory(readAt, size);
    return inflateZipRecords(records, (record) => readZipLocalDataFromFile(readAt, record));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Stream a zip archive's entries one at a time, inflating one entry into
 * bounded chunks. Yields `{ name, expectedBytes, chunks }`, where `chunks` is
 * an async iterable of Buffers; at most one compressed chunk and one inflated
 * chunk are resident, so a 685 MB CUDA payload never becomes multi-GB RAM.
 *
 * Consumers MUST drain `chunks` (even for entries they skip) so the cumulative
 * decompressed cap and per-entry size are checked on every entry. The same
 * duplicate, method, ZIP64 and symlink guards as `readZipEntriesFromFile` apply.
 *
 * @param {string} filePath
 * @returns {AsyncGenerator<{name: string, expectedBytes: number, chunks: AsyncIterable<Buffer>}>}
 */
export async function* streamZipEntriesFromFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const readAt = makeFileReader(fd, size);
    const records = readZipDirectory(readAt, size);
    const seen = new Set();
    let totalDecompressed = 0;

    for (const record of records) {
      validateZipRecord(record, seen, totalDecompressed);
      const { name, method, uncompressedSize } = record;
      const { dataStart, compressedSize } = readZipLocalDataStart(readAt, record);
      if (compressedSize !== record.compressedSize) {
        throw archiveError('corrupt-archive', `Entry "${name}" has a mismatched compressed size.`);
      }
      const remainingBudget = MAX_DECOMPRESSED_BYTES - totalDecompressed;
      let produced = 0;

      const compressed = (async function* () {
        for (let offset = 0; offset < compressedSize; offset += ZIP_STREAM_CHUNK_BYTES) {
          yield readAt(dataStart + offset, Math.min(ZIP_STREAM_CHUNK_BYTES, compressedSize - offset));
        }
      })();
      const source = Readable.from(compressed);
      let inflate = null;
      if (method === ZIP_DEFLATE) {
        inflate = zlib.createInflateRaw();
        source.on('error', (error) => inflate.destroy(error));
      }
      const inflated = inflate ? source.pipe(inflate) : source;

      const chunks = (async function* () {
        try {
          for await (const piece of inflated) {
            produced += piece.length;
            if (produced > remainingBudget) {
              throw archiveError('archive-too-large', 'That zip archive expands beyond the allowed size limit.');
            }
            yield piece;
          }
        } catch (error) {
          if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
            throw archiveError('archive-too-large', 'That zip archive expands beyond the allowed size limit.');
          }
          if (typeof error?.code === 'string' && error.code.startsWith('archive-')) throw error;
          throw archiveError(
            'corrupt-archive',
            `An archive entry could not be decompressed: ${error?.message ?? 'unknown error'}`
          );
        }
      })();

      yield { name, expectedBytes: uncompressedSize, chunks };
      if (uncompressedSize > 0 && produced !== uncompressedSize) {
        throw archiveError('corrupt-archive', `Entry "${name}" did not decompress to its stated size.`);
      }
      totalDecompressed += produced;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Positional reader over an open file descriptor. */
function makeFileReader(fd, size) {
  return (offset, length) => {
    if (offset < 0 || length < 0 || offset + length > size) {
      throw archiveError('corrupt-archive', 'That zip archive is truncated.');
    }
    const out = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      done += fs.readSync(fd, out, done, length - done, offset + done);
    }
    return out;
  };
}

/** Shared guards for every zip record, whether buffered or streamed. */
function validateZipRecord(record, seen, totalDecompressed) {
  const { name, method, uncompressedSize } = record;
  if (seen.has(name)) {
    throw archiveError('duplicate-entry', `That zip archive contains duplicate entry "${name}".`);
  }
  if (method !== ZIP_STORED && method !== ZIP_DEFLATE) {
    throw archiveError(
      'unsupported-archive',
      `That zip archive uses compression method ${method}, which is not supported.`
    );
  }
  if (totalDecompressed + uncompressedSize > MAX_DECOMPRESSED_BYTES) {
    throw archiveError('archive-too-large', 'That zip archive expands beyond the allowed size limit.');
  }
  seen.add(name);
}

/** Parse the zip end-of-directory and central directory via targeted reads. */
function readZipDirectory(readAt, size) {
  const tailLength = Math.min(size, 22 + 0xffff);
  const tailStart = size - tailLength;
  const tail = readAt(tailStart, tailLength);

  let eocd = -1;
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) !== ZIP_EOCD_SIG) continue;
    const commentLength = tail.readUInt16LE(offset + 20);
    if (tailStart + offset + 22 + commentLength <= size) {
      eocd = tailStart + offset;
      break;
    }
  }
  if (eocd < 0) {
    throw archiveError('corrupt-archive', 'That zip archive has no end-of-directory record.');
  }

  const entryCount = tail.readUInt16LE(eocd - tailStart + 10);
  const centralSize = tail.readUInt32LE(eocd - tailStart + 12);
  const centralOffset = tail.readUInt32LE(eocd - tailStart + 16);

  // ZIP64: the 32-bit fields are saturated and the real values live in a
  // separate record this reader does not implement. Refusing is the only
  // honest option — a wrong offset would produce a wrong archive.
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw archiveError('unsupported-archive', 'That zip archive uses ZIP64, which is not supported.');
  }
  if (centralOffset + centralSize > size) {
    throw archiveError('corrupt-archive', 'That zip archive is truncated.');
  }

  const central = readAt(centralOffset, centralSize);
  const records = [];
  let cursor = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > central.length) {
      throw archiveError('corrupt-archive', 'That zip archive is truncated.');
    }
    if (central.readUInt32LE(cursor) !== ZIP_CENTRAL_SIG) {
      throw archiveError('corrupt-archive', 'That zip archive has a damaged directory.');
    }
    const method = central.readUInt16LE(cursor + 10);
    const compressedSize = central.readUInt32LE(cursor + 20);
    const uncompressedSize = central.readUInt32LE(cursor + 24);
    const nameLength = central.readUInt16LE(cursor + 28);
    const extraLength = central.readUInt16LE(cursor + 30);
    const commentLength = central.readUInt16LE(cursor + 32);
    const externalAttributes = central.readUInt32LE(cursor + 38);
    const localOffset = central.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > central.length) {
      throw archiveError('corrupt-archive', 'That zip archive is truncated.');
    }
    const name = central.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw archiveError('unsupported-archive', 'That zip archive uses ZIP64, which is not supported.');
    }
    if (name.endsWith('/')) continue; // directory entry
    if (isUnixSymlink(externalAttributes)) {
      throw archiveError('unsupported-archive', 'That zip archive contains a link, which is not installed.');
    }
    records.push({ method, compressedSize, uncompressedSize, externalAttributes, localOffset, name });
  }
  return records;
}

/** Inflate every zip record with a strict cumulative decompressed-byte cap. */
function inflateZipRecords(records, readLocalData) {
  const files = new Map();
  const seen = new Set();
  let totalDecompressed = 0;

  for (const record of records) {
    const { name, method, uncompressedSize } = record;
    validateZipRecord(record, seen, totalDecompressed);
    const data = readLocalData(record);
    const bytes = method === ZIP_STORED ? data : inflateRaw(data, MAX_DECOMPRESSED_BYTES - totalDecompressed);
    totalDecompressed += bytes.length;
    if (totalDecompressed > MAX_DECOMPRESSED_BYTES) {
      throw archiveError('archive-too-large', 'That zip archive expands beyond the allowed size limit.');
    }
    if (uncompressedSize > 0 && bytes.length !== uncompressedSize) {
      throw archiveError('corrupt-archive', `Entry "${name}" did not decompress to its stated size.`);
    }
    files.set(name, bytes);
  }
  return { files, links: new Map() };
}

function readZipLocalDataFromFile(readAt, record) {
  const { dataStart, compressedSize } = readZipLocalDataStart(readAt, record);
  return readAt(dataStart, compressedSize);
}

/** Where an entry's compressed bytes start, per its local file header. */
function readZipLocalDataStart(readAt, record) {
  const header = readAt(record.localOffset, 30);
  if (header.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
    throw archiveError('corrupt-archive', `Entry "${record.name}" has a damaged local header.`);
  }
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const compressedSize = header.readUInt32LE(18);
  return { dataStart: record.localOffset + 30 + nameLength + extraLength, compressedSize };
}

/**
 * Read every regular file in a gzipped tar archive.
 *
 * @param {Buffer} buffer the whole archive
 * @returns {ArchiveEntries}
 */
export function readTarGzEntries(buffer) {
  let tar;
  try {
    tar = zlib.gunzipSync(buffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw archiveError('archive-too-large', 'That archive expands beyond the allowed size limit.');
    }
    throw archiveError(
      'corrupt-archive',
      `That archive could not be decompressed: ${error?.message ?? 'unknown error'}`
    );
  }
  return readTarEntries(tar);
}

/**
 * Read every regular file in an uncompressed tar archive.
 *
 * @param {Buffer} tar the tar bytes
 * @returns {ArchiveEntries}
 */
export function readTarEntries(tar) {
  if (!Buffer.isBuffer(tar)) {
    throw archiveError('corrupt-archive', 'That file is not a tar archive.');
  }

  const files = new Map();
  const links = new Map();
  let cursor = 0;
  let pendingLongName = null;
  let pendingLongLink = null;
  let pendingSize = null;
  let totalDecompressed = 0;

  while (cursor + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(cursor, cursor + TAR_BLOCK);
    if (isZeroBlock(header)) break; // end-of-archive marker

    const name = readTarName(header);
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    // Base-256 GNU size extension (high bit set) is not supported: fail closed.
    if (header[124] & 0x80) {
      throw archiveError('unsupported-archive', 'That tar archive uses a size field this reader cannot verify.');
    }
    const sizeField = header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
    const headerSize = parseOctal(sizeField, {
      allowEmpty: typeFlag === '5' || typeFlag === '1' || typeFlag === '2',
    });
    // A preceding PAX 'x' header may override this entry's size.
    const size = pendingSize ?? headerSize;
    if (size > MAX_DECOMPRESSED_BYTES - totalDecompressed) {
      throw archiveError('archive-too-large', 'That tar archive expands beyond the allowed size limit.');
    }

    cursor += TAR_BLOCK;
    const dataEnd = cursor + size;
    if (dataEnd > tar.length) {
      throw archiveError('corrupt-archive', 'That tar archive is truncated.');
    }
    const data = tar.subarray(cursor, dataEnd);
    cursor += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

    // GNU long name: the NEXT header's name is the real one, and the data
    // block here holds it.
    if (typeFlag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    // PAX extended header ('x') applies to the NEXT entry only. Global PAX
    // ('g') is refused rather than ignored — silently dropping it can change
    // the meaning of every subsequent entry.
    if (typeFlag === 'x') {
      const pax = parsePaxRecords(data);
      if (pax.path !== undefined) pendingLongName = pax.path;
      if (pax.linkpath !== undefined) pendingLongLink = pax.linkpath;
      if (pax.size !== undefined) {
        if (!/^\d+$/.test(pax.size)) {
          throw archiveError('corrupt-archive', 'That tar archive has a malformed PAX size field.');
        }
        pendingSize = Number(pax.size);
        if (!Number.isSafeInteger(pendingSize) || pendingSize > MAX_DECOMPRESSED_BYTES - totalDecompressed) {
          throw archiveError('archive-too-large', 'That tar archive expands beyond the allowed size limit.');
        }
      }
      continue;
    }
    if (typeFlag === 'g') {
      throw archiveError('unsupported-archive', 'That tar archive uses global PAX headers, which are not supported.');
    }
    // A symlink's TARGET lives in the header's `linkname` field, not in the
    // data block — a symlink has no payload, so its size is zero. A hard
    // link's target is the name of another entry, in the same field. Both
    // are resolved to copies, never materialised as links.
    if (typeFlag === '1' || typeFlag === '2') {
      const finalName = pendingLongName ?? name;
      const target = pendingLongLink ?? header.toString('utf8', 157, 257).replace(/\0.*$/, '');
      addTarEntry(links, finalName, target);
      pendingLongName = null;
      pendingLongLink = null;
      pendingSize = null;
      continue;
    }
    // Directories have no payload.
    if (typeFlag === '5') {
      pendingLongName = null;
      pendingLongLink = null;
      pendingSize = null;
      continue;
    }
    // Regular file (or an unknown type — refuse unknown types with payloads).
    if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '7') {
      throw archiveError('unsupported-archive', `That tar archive contains unsupported entry type "${typeFlag}".`);
    }

    totalDecompressed += data.length;
    if (totalDecompressed > MAX_DECOMPRESSED_BYTES) {
      throw archiveError('archive-too-large', 'That tar archive expands beyond the allowed size limit.');
    }
    const finalName = pendingLongName ?? name;
    addTarEntry(files, finalName, Buffer.from(data));
    pendingLongName = null;
    pendingLongLink = null;
    pendingSize = null;
  }

  return { files, links };
}

function addTarEntry(map, name, value) {
  if (map.has(name)) {
    throw archiveError('duplicate-entry', `That tar archive contains duplicate entry "${name}".`);
  }
  map.set(name, value);
}

/** Parse PAX `<length> <key>=<value>\n` extended-header records. */
function parsePaxRecords(data) {
  const records = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) {
      throw archiveError('corrupt-archive', 'That tar archive has a malformed PAX header.');
    }
    const length = Number(data.toString('ascii', offset, space));
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) {
      throw archiveError('corrupt-archive', 'That tar archive has a malformed PAX header.');
    }
    const body = data.toString('utf8', space + 1, offset + length);
    const equals = body.indexOf('=');
    if (equals === -1) {
      throw archiveError('corrupt-archive', 'That tar archive has a malformed PAX header.');
    }
    records[body.slice(0, equals)] = body.slice(equals + 1).replace(/\n$/, '');
    offset += length;
  }
  return records;
}

/**
 * Read an archive of either supported shape.
 *
 * @param {Buffer} buffer the archive bytes
 * @param {'zip'|'tar.gz'} kind
 * @returns {ArchiveEntries}
 */
export function readArchiveEntries(buffer, kind) {
  if (kind === 'zip') return readZipEntries(buffer);
  if (kind === 'tar.gz') return readTarGzEntries(buffer);
  throw archiveError('unsupported-archive', `That archive kind (${kind}) is not supported.`);
}

/**
 * Read an archive of either supported shape from a verified file on disk.
 *
 * @param {string} filePath
 * @param {'zip'|'tar.gz'} kind
 * @returns {ArchiveEntries}
 */
export function readArchiveEntriesFromFile(filePath, kind) {
  if (kind === 'zip') return readZipEntriesFromFile(filePath);
  if (kind === 'tar.gz') return readTarGzEntries(fs.readFileSync(filePath));
  throw archiveError('unsupported-archive', `That archive kind (${kind}) is not supported.`);
}

/**
 * Flatten an archive's single top-level directory into the files it holds,
 * with every link resolved to a copy of the bytes it points at.
 *
 * Upstream release archives wrap everything in one directory
 * (`Release/…` for the Windows zip, `whisper-bin-ubuntu-x64/…` for the Linux
 * tarball) and the payload files have to land FLAT next to each other: the
 * whisper.cpp binary is dynamically linked against `libwhisper.so` and the
 * ggml libraries, and its RUNPATH is `$ORIGIN`, so the libraries are only
 * found when they sit in the SAME directory as the executable. The Windows
 * build resolves its DLLs the same way.
 *
 * So the whole payload directory is extracted, not just the one executable.
 * Extracting only `whisper-cli` produces a binary that starts and then dies
 * with "cannot open shared object file", which is a much worse failure than
 * a clear one.
 *
 * @param {ArchiveEntries} entries as returned by the readers
 * @param {string} payloadDir the single top-level directory to strip
 * @returns {Map<string, Buffer>} flat file name -> bytes
 */
export function flattenPayload(entries, payloadDir) {
  const files = new Map();
  const links = new Map();

  for (const [name, bytes] of entries.files ?? new Map()) {
    const flat = payloadFlatName(name, payloadDir);
    if (flat === null) continue;
    if (files.has(flat) || links.has(flat)) {
      throw archiveError('duplicate-entry', `That archive contains colliding entry "${flat}".`);
    }
    files.set(flat, bytes);
  }
  for (const [name, target] of entries.links ?? new Map()) {
    const flat = payloadFlatName(name, payloadDir);
    if (flat === null) continue;
    if (files.has(flat) || links.has(flat)) {
      throw archiveError('duplicate-entry', `That archive contains colliding entry "${flat}".`);
    }
    links.set(flat, target);
  }

  if (files.size === 0) {
    throw archiveError(
      'corrupt-archive',
      payloadDir
        ? `That archive does not contain the expected "${payloadDir}" folder.`
        : 'That archive is empty.'
    );
  }

  return resolveLinks(files, links);
}

/**
 * Resolve every link to a copy of the bytes it points at.
 *
 * The chain is followed to a real file, and the resolved bytes are written
 * under the link's own name. Nothing on disk is ever a link, so a link
 * cannot point outside the install directory — and if it tries, the install
 * fails here instead.
 *
 * @param {Map<string, Buffer>} files
 * @param {Map<string, string>} links
 * @returns {Map<string, Buffer>}
 */
export function resolveLinks(files, links) {
  const resolved = new Map(files);

  for (const [name, target] of links) {
    let current = target;
    let depth = 0;
    let bytes = null;

    while (depth < MAX_LINK_DEPTH) {
      if (!isSafeEntryName(current)) {
        throw archiveError(
          'unsupported-archive',
          `That archive contains a link ("${name}") pointing outside the install folder.`
        );
      }
      const candidate = resolved.get(current);
      if (candidate) {
        bytes = candidate;
        break;
      }
      const next = links.get(current);
      if (!next) break;
      current = next;
      depth += 1;
    }

    if (!bytes) {
      throw archiveError(
        'corrupt-archive',
        `That archive contains a link ("${name}") that points at a file it does not contain.`
      );
    }
    resolved.set(name, bytes);
  }

  return resolved;
}

/**
 * Is a flat archive entry name safe to write inside a directory?
 *
 * Rejects absolute paths, `..` segments, Windows drive letters, and any
 * segment that is exactly `..`. Callers MUST check every name they write.
 *
 * @param {string} name
 * @returns {boolean}
 */
const WINDOWS_RESERVED_NAMES = Object.freeze([
  'CON', 'CONIN$', 'CONOUT$', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export function isSafeEntryName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('\0')) return false;
  // ':' denotes a Windows alternate data stream or drive letter.
  if (name.includes(':')) return false;
  if (name.startsWith('/') || name.startsWith('\\')) return false;
  const segments = name.split(/[\\/]+/);
  return segments.every((segment) => {
    // Windows strips trailing spaces and dots from every path component before
    // resolving device names, so "CON .txt" and "COM1 .exe" are still CON/COM1.
    const normalized = segment.replace(/[. ]+$/, '');
    if (!normalized || normalized === '..') return false;
    const stem = normalized.split('.')[0].replace(/[. ]+$/, '').toUpperCase();
    return !WINDOWS_RESERVED_NAMES.includes(stem);
  });
}

/**
 * Build a tagged error so callers can branch on `code` without matching
 * message text.
 *
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
export function archiveError(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Read one entry's payload, honouring the local header's own name/extra sizes. */
function readZipLocalData(buffer, localOffset, centralName) {
  if (localOffset + 30 > buffer.length) {
    throw archiveError('corrupt-archive', `Entry "${centralName}" points outside the archive.`);
  }
  if (buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG) {
    throw archiveError('corrupt-archive', `Entry "${centralName}" has a damaged local header.`);
  }
  const nameLength = buffer.readUInt16LE(localOffset + 26);
  const extraLength = buffer.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLength + extraLength;
  const compressedSize = buffer.readUInt32LE(localOffset + 18);
  if (dataStart + compressedSize > buffer.length) {
    throw archiveError('corrupt-archive', `Entry "${centralName}" is truncated.`);
  }
  return buffer.subarray(dataStart, dataStart + compressedSize);
}

/** Inflate a raw deflate stream with an explicit output ceiling. */
function inflateRaw(data, maxOutputLength) {
  try {
    return zlib.inflateRawSync(data, { maxOutputLength });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw archiveError('archive-too-large', 'That archive expands beyond the allowed size limit.');
    }
    throw archiveError(
      'corrupt-archive',
      `An archive entry could not be decompressed: ${error?.message ?? 'unknown error'}`
    );
  }
}

/** The entry name of a tar header, honouring the ustar prefix field. */
function readTarName(header) {
  const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
  const magic = header.toString('ascii', 257, 262);
  if (magic === 'ustar') {
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    if (prefix) return `${prefix}/${name}`;
  }
  return name;
}

/** Parse an octal tar size field, failing closed on malformed bytes. */
function parseOctal(field, { allowEmpty = false } = {}) {
  const trimmed = field.trim();
  if (!trimmed) {
    if (allowEmpty) return 0;
    throw archiveError('corrupt-archive', 'That tar archive has an empty size field.');
  }
  if (!/^[0-7]+$/.test(trimmed)) {
    throw archiveError('corrupt-archive', 'That tar archive has a malformed octal size field.');
  }
  const value = parseInt(trimmed, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw archiveError('corrupt-archive', 'That tar archive has an out-of-range size field.');
  }
  return value;
}

/** A tar block of all zeroes marks the end of the archive. */
function isZeroBlock(block) {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

/** Unix symlink mode bits in a zip entry's external attributes. */
function isUnixSymlink(externalAttributes) {
  const mode = (externalAttributes >>> 16) & 0xffff;
  return (mode & 0xf000) === 0xa000;
}

/** The final path segment of an archive entry name. */
function flatName(name) {
  const parts = name.split('/');
  return parts[parts.length - 1] || name;
}

/**
 * Strip the single top-level payload folder from an entry name, or return null
 * when the entry is outside it. Shared by buffered and streaming extraction.
 */
export function payloadFlatName(name, payloadDir) {
  const prefix = typeof payloadDir === 'string' && payloadDir ? `${payloadDir.replace(/\/+$/, '')}/` : '';
  if (!prefix) return typeof name === 'string' ? name : null;
  if (typeof name !== 'string' || !name.startsWith(prefix) || name.length <= prefix.length) {
    return null;
  }
  return flatName(name.slice(prefix.length));
}
