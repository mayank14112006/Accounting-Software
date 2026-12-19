/**
 * Pure TypeScript offline UPI QR Code SVG generator (ISO/IEC 18004 Byte mode, ECC-L).
 * Zero external dependencies and zero network calls.
 * Supports payloads up to 134 UTF-8 bytes (Versions 1–6).
 */

export function buildUpiPaymentUri(params: {
  upiId: string;
  payeeName: string;
  amountPaise?: number;
  note?: string;
}): string {
  const query = new URLSearchParams();
  query.set("pa", params.upiId.trim());
  query.set("pn", params.payeeName.trim().slice(0, 40));
  if (params.amountPaise && params.amountPaise > 0) {
    query.set("am", (params.amountPaise / 100).toFixed(2));
  }
  query.set("cu", "INR");
  if (params.note?.trim()) {
    query.set("tn", params.note.trim().slice(0, 30));
  }
  return `upi://pay?${query.toString()}`;
}

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewords: number;
  align: number[];
}

// Single-block ECC-L specs (Versions 1..6) per ISO 18004 Table 9
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewords: 7, align: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewords: 10, align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewords: 15, align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewords: 20, align: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecCodewords: 26, align: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecCodewords: 18, align: [6, 34] },
];

// Note: Version 6 ECC-L uses 2 interleaved blocks of (68 data, 18 ec)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ res[0]!;
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i++) {
      res[i] = res[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return res;
}

function encodeByteData(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(bytes.length, 8); // Char count indicator (v1..v9)
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length && idx < spec.dataCodewords; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | (bits[i + j] ?? 0);
    data[idx++] = val;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (idx < spec.dataCodewords) {
    data[idx++] = padBytes[padIdx % 2]!;
    padIdx += 1;
  }

  if (spec.version === 6) {
    // Interleave 2 blocks of (68 data, 18 ec)
    const d1 = data.slice(0, 68);
    const d2 = data.slice(68, 136);
    const e1 = rsComputeEcc(d1, 18);
    const e2 = rsComputeEcc(d2, 18);
    const out = new Uint8Array(136 + 36);
    let p = 0;
    for (let i = 0; i < 68; i++) {
      out[p++] = d1[i]!;
      out[p++] = d2[i]!;
    }
    for (let i = 0; i < 18; i++) {
      out[p++] = e1[i]!;
      out[p++] = e2[i]!;
    }
    return out;
  }

  const ecc = rsComputeEcc(data, spec.ecCodewords);
  const out = new Uint8Array(data.length + ecc.length);
  out.set(data, 0);
  out.set(ecc, data.length);
  return out;
}

function setFinder(modules: number[][], reserved: boolean[][], r: number, c: number) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= modules.length || cc >= modules.length) continue;
      reserved[rr]![cc] = true;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      modules[rr]![cc] = inOuter && (onBorder || inCenter) ? 1 : 0;
    }
  }
}

function setAlignment(modules: number[][], reserved: boolean[][], cr: number, cc: number) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const rr = cr + dr;
      const cc2 = cc + dc;
      reserved[rr]![cc2] = true;
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      modules[rr]![cc2] = dark ? 1 : 0;
    }
  }
}

// Precomputed BCH(15,5) format bits for ECC-L (01) with mask 0..7
const FORMAT_INFO_L: readonly number[] = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

function applyFormatInfo(modules: number[][], reserved: boolean[][], mask: number) {
  const size = modules.length;
  const bits = FORMAT_INFO_L[mask]!;
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> i) & 1;
    // Vertical around top-left finder
    if (i < 6) {
      modules[i]![8] = bit;
      reserved[i]![8] = true;
    } else if (i < 8) {
      modules[i + 1]![8] = bit;
      reserved[i + 1]![8] = true;
    } else {
      modules[size - 15 + i]![8] = bit;
      reserved[size - 15 + i]![8] = true;
    }

    // Horizontal around top-left & top-right finder
    if (i < 8) {
      modules[8]![size - i - 1] = bit;
      reserved[8]![size - i - 1] = true;
    } else if (i < 9) {
      modules[8]![15 - i] = bit;
      reserved[8]![15 - i] = true;
    } else {
      modules[8]![14 - i] = bit;
      reserved[8]![14 - i] = true;
    }
  }
  modules[size - 8]![8] = 1; // Dark module
  reserved[size - 8]![8] = true;
}

export function generateQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((s) => bytes.length <= s.dataCodewords - 2);
  if (!spec) return null;

  const size = spec.size;
  const modules: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  const reserved: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  setFinder(modules, reserved, 0, 0);
  setFinder(modules, reserved, 0, size - 7);
  setFinder(modules, reserved, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    modules[6]![i] = bit;
    reserved[6]![i] = true;
    modules[i]![6] = bit;
    reserved[i]![6] = true;
  }

  // Alignment patterns (skip corners overlapping finders)
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r]![c]) continue;
      setAlignment(modules, reserved, r, c);
    }
  }

  // Reserve format info area
  applyFormatInfo(modules, reserved, 0);

  // Place data codewords in zig-zag order
  const codewords = encodeByteData(bytes, spec);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (reserved[row]![c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        // Mask 0: (row + col) % 2 === 0
        modules[row]![c] = bit ^ ((row + c) % 2 === 0 ? 1 : 0);
      }
    }
    upward = !upward;
  }

  return modules.map((row) => row.map((cell) => cell === 1));
}

export function qrMatrixToSvgPath(matrix: boolean[][]): string {
  const parts: string[] = [];
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r]!;
    for (let c = 0; c < row.length; c++) {
      if (row[c]) {
        parts.push(`M${c},${r}h1v1h-1z`);
      }
    }
  }
  return parts.join("");
}
