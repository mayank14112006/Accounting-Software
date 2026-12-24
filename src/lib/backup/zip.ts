import zlib from "node:zlib";
import { ValidationError } from "../accounting/errors.ts";

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure TypeScript standard PKZIP creator (method 8 = Deflate via Node built-in zlib).
 * Produces valid .zip files readable by Windows Explorer, macOS Finder, and 7-Zip.
 * Zero external dependencies.
 */
export function createZipBuffer(entries: readonly ZipEntry[]): Buffer {
  return assembleZip(entries.map((e) => ({ name: e.name, rawLength: e.data.length, compressed: zlib.deflateRawSync(e.data), crc: crc32(e.data) })));
}

/**
 * The same zip, made without holding up everyone else (Round 6 B4). Packing a large data file in
 * one go kept every bill save waiting until it was done; here the packing runs off the main
 * thread and the check sum is worked out a piece at a time, letting other requests through.
 */
export async function createZipBufferAsync(entries: readonly ZipEntry[]): Promise<Buffer> {
  const packed: PackedEntry[] = [];
  for (const e of entries) {
    const compressed = await new Promise<Buffer>((resolve, reject) => zlib.deflateRaw(e.data, { level: e.data.length > 64 * 1024 * 1024 ? 1 : zlib.constants.Z_DEFAULT_COMPRESSION }, (err, out) => (err ? reject(err) : resolve(out))));
    packed.push({ name: e.name, rawLength: e.data.length, compressed, crc: await crc32Gently(e.data) });
  }
  return assembleZip(packed);
}

const nativeCrc32 = (zlib as unknown as { crc32?: (data: Buffer, value?: number) => number }).crc32;

async function crc32Gently(buf: Buffer): Promise<number> {
  const STEP = 8 * 1024 * 1024;
  if (buf.length <= STEP) return nativeCrc32 ? nativeCrc32(buf) >>> 0 : crc32(buf);
  let c = nativeCrc32 ? 0 : 0xffffffff;
  for (let at = 0; at < buf.length; at += STEP) {
    const piece = buf.subarray(at, Math.min(buf.length, at + STEP));
    if (nativeCrc32) c = nativeCrc32(piece, c);
    else for (let i = 0; i < piece.length; i++) c = CRC_TABLE[(c ^ piece[i]!) & 0xff]! ^ (c >>> 8);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return (nativeCrc32 ? c : c ^ 0xffffffff) >>> 0;
}

interface PackedEntry {
  name: string;
  rawLength: number;
  compressed: Buffer;
  crc: number;
}

function assembleZip(entries: readonly PackedEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(safeName, "utf8");
    const raw = { length: entry.rawLength };
    const compressed = entry.compressed;
    const crc = entry.crc;

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, endRecord]);
}

/**
 * Pure TypeScript PKZIP reader supporting Stored (0) and Deflate (8) entries.
 * Guards against path traversal (`..`).
 */
export function readZipBuffer(zipBuf: Buffer): ZipEntry[] {
  // Locate End of Central Directory signature
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new ValidationError("Please choose a valid .zip backup file.");
  }

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];

  for (let i = 0; i < entryCount; i++) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new ValidationError("Please choose a valid .zip backup file (archive directory is corrupted).");
    }
    const method = zipBuf.readUInt16LE(cdOffset + 10);
    const expectedCrc = zipBuf.readUInt32LE(cdOffset + 16);
    const compSize = zipBuf.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");

    cdOffset += 46 + nameLen + extraLen + commentLen;

    // Reject path traversal entries
    if (name.includes("..") || name.startsWith("/") || name.includes(":")) {
      throw new ValidationError("This file is not a backup made by this app: it holds a file with an unsafe name. Nothing was restored.");
    }

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ValidationError("Please choose a valid .zip backup file (file header is corrupted).");
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compSlice);
      } catch {
        throw new ValidationError("This backup file is damaged and cannot be read. Nothing was restored.");
      }
    } else {
      throw new ValidationError("This zip file was not made by this app's backup. Nothing was restored.");
    }

    if (crc32(data) !== expectedCrc) {
      throw new ValidationError("This backup file is damaged and cannot be read. Nothing was restored.");
    }
    entries.push({ name, data });
  }

  return entries;
}
