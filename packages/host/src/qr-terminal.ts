interface VersionSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: number;
  group2Blocks?: number;
  alignment: readonly number[];
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, blocks: 1, alignment: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, blocks: 1, alignment: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, blocks: 1, alignment: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, blocks: 1, alignment: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, blocks: 1, alignment: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, blocks: 2, alignment: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 20, blocks: 2, alignment: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 24, blocks: 2, alignment: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 30, blocks: 2, alignment: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 18, blocks: 2, group2Blocks: 2, alignment: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 20, blocks: 4, alignment: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 24, blocks: 2, group2Blocks: 2, alignment: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecPerBlock: 26, blocks: 4, alignment: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecPerBlock: 30, blocks: 3, group2Blocks: 1, alignment: [6, 26, 46, 66] },
  { version: 15, totalCodewords: 655, ecPerBlock: 22, blocks: 5, group2Blocks: 1, alignment: [6, 26, 48, 70] },
  { version: 16, totalCodewords: 733, ecPerBlock: 24, blocks: 5, group2Blocks: 1, alignment: [6, 26, 50, 74] },
];

function versionBits(version: number): number | undefined {
  if (version < 7) return undefined;
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if (((rem >>> i) & 1) !== 0) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function gfMul(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) result ^= x;
    const carry = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (carry) x ^= 0x1d;
    y >>>= 1;
  }
  return result;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!;
      next[j + 1] ^= gfMul(poly[j]!, root);
    }
    poly = next;
    root = gfMul(root, 2);
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i++) {
      rem[i] ^= gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalBlocks = spec.blocks + (spec.group2Blocks ?? 0);
  const dataCapacity = spec.totalCodewords - totalBlocks * spec.ecPerBlock;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const capacityBits = dataCapacity * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = new Uint8Array(dataCapacity);
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b]!;
    out[i / 8] = byte;
  }
  let padIndex = bits.length / 8;
  const pads = [0xec, 0x11];
  let toggle = 0;
  while (padIndex < dataCapacity) {
    out[padIndex++] = pads[toggle++ & 1]!;
  }
  return out;
}

function interleave(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const g1 = spec.blocks;
  const g2 = spec.group2Blocks ?? 0;
  const totalBlocks = g1 + g2;
  const shortLen = Math.floor(data.length / totalBlocks);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < totalBlocks; b++) {
    const len = b < g1 ? shortLen : shortLen + 1;
    const slice = data.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }
  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxDataLen = shortLen + (g2 > 0 ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[pos++] = block[i]!;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) result[pos++] = block[i]!;
  }
  return result;
}

function formatBits(mask: number): number {
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (((rem >>> i) & 1) !== 0) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find(v => {
    const totalBlocks = v.blocks + (v.group2Blocks ?? 0);
    const dataCap = v.totalCodewords - totalBlocks * v.ecPerBlock;
    const overheadBits = 4 + (v.version <= 9 ? 8 : 16);
    return bytes.length * 8 + overheadBits <= dataCap * 8;
  });
  if (!spec) throw new Error("Pairing URI exceeds QR capacity");
  const size = spec.version * 4 + 17;
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r]![c] = dark;
      reserved[r]![c] = true;
    }
  };
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFn(r0 + dr, c0 + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);
  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      const overlapsFinder = (r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, false);
    setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true);
  const vBits = versionBits(spec.version);
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }
  const codewords = interleave(encodeDataCodewords(bytes, spec), spec);
  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (reserved[r]![c]) continue;
        const byteIdx = bitIndex >>> 3;
        const bit = byteIdx < codewords.length ? ((codewords[byteIdx]! >>> (7 - (bitIndex & 7))) & 1) !== 0 : false;
        bitIndex++;
        modules[r]![c] = ((r + c) % 2 === 0) ? !bit : bit;
      }
    }
    upward = !upward;
  }
  const fmt = formatBits(0);
  for (let i = 0; i <= 5; i++) setFn(8, i, ((fmt >>> (14 - i)) & 1) !== 0);
  setFn(8, 7, ((fmt >>> 8) & 1) !== 0);
  setFn(8, 8, ((fmt >>> 7) & 1) !== 0);
  setFn(7, 8, ((fmt >>> 6) & 1) !== 0);
  for (let i = 9; i < 15; i++) setFn(14 - i, 8, ((fmt >>> (14 - i)) & 1) !== 0);
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, ((fmt >>> i) & 1) !== 0);
  for (let i = 8; i < 15; i++) setFn(size - 15 + i, 8, ((fmt >>> i) & 1) !== 0);
  return modules;
}

export function renderTerminalQr(text: string): string {
  const matrix = encodeQrMatrix(text);
  const quiet = 2;
  const size = matrix.length + quiet * 2;
  const dark = (r: number, c: number) => {
    const mr = r - quiet;
    const mc = c - quiet;
    return mr >= 0 && mr < matrix.length && mc >= 0 && mc < matrix.length && Boolean(matrix[mr]![mc]);
  };
  const lines: string[] = [];
  for (let r = 0; r < size; r += 2) {
    let line = "";
    for (let c = 0; c < size; c++) {
      const top = dark(r, c);
      const bottom = r + 1 < size ? dark(r + 1, c) : false;
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
