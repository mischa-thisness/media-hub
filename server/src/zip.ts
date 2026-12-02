import fs from 'fs';
import zlib from 'zlib';

export interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

function normalizeZipPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Pure zero-dependency ZIP central directory reader using Node's built-in zlib.
 * Eliminates the macOS/Unix `/usr/bin/unzip` dependency so EPUB cover & chapter
 * extraction works identically on Windows, macOS, and Linux.
 */
export function listZipEntries(zipPath: string): ZipEntry[] {
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) throw new Error('Invalid ZIP file (too small)');

  // Locate End of Central Directory (EOCD) scanning backwards up to 65KB + 22 bytes
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP End of Central Directory not found');

  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('Corrupt ZIP central directory');

  const entries: ZipEntry[] = [];
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (ptr + 46 <= cdEnd) {
    if (buf.readUInt32LE(ptr) !== CD_SIG) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const nameStart = ptr + 46;
    if (nameStart + nameLen > buf.length) break;

    const name = normalizeZipPath(buf.subarray(nameStart, nameStart + nameLen).toString('utf8'));
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset });
    ptr = nameStart + nameLen + extraLen + commentLen;
  }

  return entries;
}

export function readZipEntryBuffer(zipPath: string, entryPath: string, maxBytes = MAX_ENTRY_BYTES): Buffer {
  const target = normalizeZipPath(entryPath);
  const targetLower = target.toLowerCase();
  const buf = fs.readFileSync(zipPath);
  const entries = listZipEntriesFromBuffer(buf);

  const entry =
    entries.find((e) => e.name === target) ??
    entries.find((e) => e.name.toLowerCase() === targetLower);
  if (!entry) {
    throw new Error(`ZIP entry not found: ${entryPath}`);
  }
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) {
    throw new Error(`ZIP entry exceeds max allowed size: ${entryPath}`);
  }

  const lfh = entry.localHeaderOffset;
  if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== LFH_SIG) {
    throw new Error(`Invalid local file header for ${entryPath}`);
  }
  const lfhNameLen = buf.readUInt16LE(lfh + 26);
  const lfhExtraLen = buf.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`Truncated ZIP entry data: ${entryPath}`);
  }

  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return Buffer.from(raw);
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
  }
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entryPath}`);
}

export function readZipEntryText(zipPath: string, entryPath: string, maxBytes = MAX_ENTRY_BYTES): string {
  return readZipEntryBuffer(zipPath, entryPath, maxBytes).toString('utf8');
}

function listZipEntriesFromBuffer(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) throw new Error('Invalid ZIP file (too small)');
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP End of Central Directory not found');

  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('Corrupt ZIP central directory');

  const entries: ZipEntry[] = [];
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (ptr + 46 <= cdEnd) {
    if (buf.readUInt32LE(ptr) !== CD_SIG) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const nameStart = ptr + 46;
    if (nameStart + nameLen > buf.length) break;

    const name = normalizeZipPath(buf.subarray(nameStart, nameStart + nameLen).toString('utf8'));
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset });
    ptr = nameStart + nameLen + extraLen + commentLen;
  }
  return entries;
}
