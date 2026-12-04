import { crc32, deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_CHANNELS = new Map([[0, 1], [2, 3], [4, 2], [6, 4]]);
const PNG_DISCARDED_CHUNKS = new Set(["tEXt", "zTXt", "iTXt", "tIME", "pHYs", "sRGB"]);
const PNG_MAX_PIXELS = 2_500_000;
const PNG_SCAN_MAX_BYTES = 3 * 1024 * 1024;

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function canonicalDuelPng(bytes: Buffer, width: number, height: number): Buffer | undefined {
  if (bytes.length > PNG_SCAN_MAX_BYTES || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  let header: Buffer | undefined;
  let trailingMetadata = false;
  let finished = false;
  const imageData: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + size + 12;
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return undefined;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== "IHDR" || size !== 13) return undefined;
      header = bytes.subarray(offset + 8, end - 4);
    } else if (type === "IDAT" && !trailingMetadata) {
      imageData.push(bytes.subarray(offset + 8, end - 4));
    } else if (type === "IEND" && size === 0 && end === bytes.length) {
      finished = true;
      break;
    } else if (PNG_DISCARDED_CHUNKS.has(type)) {
      trailingMetadata = imageData.length > 0;
    } else return undefined;
    offset = end;
  }
  if (!header || !finished || !imageData.length || header.readUInt32BE(0) !== width || header.readUInt32BE(4) !== height
    || width === 0 || height === 0 || width * height > PNG_MAX_PIXELS || header[8] !== 8
    || header[10] !== 0 || header[11] !== 0 || header[12] !== 0) return undefined;
  const channels = PNG_CHANNELS.get(header[9]);
  if (channels === undefined) return undefined;
  const stride = width * channels + 1;
  const expected = stride * height;
  try {
    const rows = inflateSync(Buffer.concat(imageData), { maxOutputLength: expected });
    if (rows.length !== expected) return undefined;
    for (let row = 0; row < rows.length; row += stride) {
      if (rows[row] > 4) return undefined;
    }
    return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
  } catch {
    return undefined;
  }
}
