import { promises as fsp } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

export const MAX_DRAG_FILE_COUNT = 256;
export const MAX_DRAG_ICON_DATA_URL_LENGTH = 512 * 1024;

export interface ParsedFileDragRequest {
  paths: string[];
  iconDataUrl: string | null;
}

const ALLOWED_ICON_DATA_URL_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function parseFileDragRequest(input: unknown): ParsedFileDragRequest | null {
  if (!input || typeof input !== "object") return null;
  const candidate = input as { paths?: unknown; iconDataUrl?: unknown };
  if (!Array.isArray(candidate.paths) || candidate.paths.length === 0) return null;

  const seen = new Set<string>();
  const paths: string[] = [];
  for (const raw of candidate.paths) {
    if (paths.length >= MAX_DRAG_FILE_COUNT) break;
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\0")) continue;
    const normalized = path.normalize(trimmed);
    if (!path.isAbsolute(normalized)) continue;
    const dedupKey = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    paths.push(normalized);
  }
  if (paths.length === 0) return null;

  let iconDataUrl: string | null = null;
  if (
    typeof candidate.iconDataUrl === "string" &&
    candidate.iconDataUrl.length > 0 &&
    candidate.iconDataUrl.length <= MAX_DRAG_ICON_DATA_URL_LENGTH &&
    ALLOWED_ICON_DATA_URL_PREFIX.test(candidate.iconDataUrl)
  ) {
    iconDataUrl = candidate.iconDataUrl;
  }

  return { paths, iconDataUrl };
}

export async function resolveExistingDragFiles(
  paths: readonly string[],
  statFn: (targetPath: string) => Promise<{ isFile(): boolean }> = fsp.stat
): Promise<string[]> {
  const existing: string[] = [];
  for (const filePath of paths) {
    try {
      const stats = await statFn(filePath);
      if (stats.isFile()) {
        existing.push(filePath);
      }
    } catch {
      // Skip files that disappeared or cannot be read.
    }
  }
  return existing;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

let cachedFallbackIconPng: Buffer | null = null;

/** Generates a 32x32 RGBA PNG fallback icon so Windows startDrag always receives a non-empty NativeImage. */
export function buildFallbackDragIconPng(): Buffer {
  if (cachedFallbackIconPng) return cachedFallbackIconPng;
  const width = 32;
  const height = 32;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + 1 + x * 4;
      const inDoc = x >= 5 && x <= 26 && y >= 3 && y <= 28;
      const inCornerCut = x >= 20 && y <= 9 && x - 20 + (9 - y) > 6;
      const inFold = x >= 20 && x <= 26 && y >= 3 && y <= 9 && !inCornerCut;
      if (!inDoc || inCornerCut) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
      } else if (
        x === 5 ||
        x === 26 ||
        y === 3 ||
        y === 28 ||
        (inFold && (x === 20 || y === 9))
      ) {
        raw[idx] = 160;
        raw[idx + 1] = 185;
        raw[idx + 2] = 225;
        raw[idx + 3] = 235;
      } else if (inFold) {
        raw[idx] = 74;
        raw[idx + 1] = 88;
        raw[idx + 2] = 114;
        raw[idx + 3] = 230;
      } else {
        raw[idx] = 44;
        raw[idx + 1] = 52;
        raw[idx + 2] = 68;
        raw[idx + 3] = 225;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  cachedFallbackIconPng = Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
  return cachedFallbackIconPng;
}
