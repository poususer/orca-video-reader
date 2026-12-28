/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L, Versions 1-10).
 * Supports up to 271 UTF-8 bytes — covers Bilibili QR login URLs (~90 bytes) with ample headroom,
 * requiring zero npm packages so GitHub-installed Orca plugins work out of the box.
 */

// GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncodeBlock(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], factor);
  }
  return rem;
}

// ISO/IEC 18004 Table 9 — Error Correction Level L, Versions 1..10
// [version, dataCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw, alignCoords]
const VERSION_TABLE = [
  null,
  { v: 1, dataCw: 19, ecPerBlock: 7, g1Count: 1, g1Data: 19, g2Count: 0, g2Data: 0, align: [] },
  { v: 2, dataCw: 34, ecPerBlock: 10, g1Count: 1, g1Data: 34, g2Count: 0, g2Data: 0, align: [6, 18] },
  { v: 3, dataCw: 55, ecPerBlock: 15, g1Count: 1, g1Data: 55, g2Count: 0, g2Data: 0, align: [6, 22] },
  { v: 4, dataCw: 80, ecPerBlock: 20, g1Count: 1, g1Data: 80, g2Count: 0, g2Data: 0, align: [6, 26] },
  { v: 5, dataCw: 108, ecPerBlock: 26, g1Count: 1, g1Data: 108, g2Count: 0, g2Data: 0, align: [6, 30] },
  { v: 6, dataCw: 136, ecPerBlock: 18, g1Count: 2, g1Data: 68, g2Count: 0, g2Data: 0, align: [6, 34] },
  { v: 7, dataCw: 156, ecPerBlock: 20, g1Count: 2, g1Data: 78, g2Count: 0, g2Data: 0, align: [6, 22, 38] },
  { v: 8, dataCw: 194, ecPerBlock: 24, g1Count: 2, g1Data: 97, g2Count: 0, g2Data: 0, align: [6, 24, 42] },
  { v: 9, dataCw: 232, ecPerBlock: 30, g1Count: 2, g1Data: 116, g2Count: 0, g2Data: 0, align: [6, 26, 46] },
  { v: 10, dataCw: 274, ecPerBlock: 18, g1Count: 2, g1Data: 68, g2Count: 2, g2Data: 69, align: [6, 28, 50] },
];

function selectVersion(byteLength) {
  for (let v = 1; v < VERSION_TABLE.length; v++) {
    const info = VERSION_TABLE[v];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const maxBytes = Math.floor((info.dataCw * 8 - headerBits) / 8);
    if (byteLength <= maxBytes) return info;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 271 bytes)`);
}

function encodeDataCodewords(bytes, info) {
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Byte mode indicator (0100) + length
  pushBits(0b0100, 4);
  pushBits(bytes.length, info.v <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const totalDataBits = info.dataCw * 8;
  const termLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(info.dataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    out[byteIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < info.dataCw) {
    out[byteIdx++] = padBytes[padIdx];
    padIdx ^= 1;
  }
  return out;
}

function buildFinalCodewords(dataCodewords, info) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  const addBlocks = (count, size) => {
    for (let i = 0; i < count; i++) {
      const slice = dataCodewords.subarray(offset, offset + size);
      offset += size;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncodeBlock(slice, info.ecPerBlock));
    }
  };
  addBlocks(info.g1Count, info.g1Data);
  addBlocks(info.g2Count, info.g2Data);

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const totalLen =
    dataBlocks.reduce((acc, b) => acc + b.length, 0) +
    ecBlocks.reduce((acc, b) => acc + b.length, 0);
  const result = new Uint8Array(totalLen);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (i < dataBlocks[b].length) result[pos++] = dataBlocks[b][i];
    }
  }
  for (let i = 0; i < info.ecPerBlock; i++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      result[pos++] = ecBlocks[b][i];
    }
  }
  return result;
}

function computeFormatBits(maskPattern) {
  // EC Level L = 0b01
  const data = (0b01 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function setupBaseMatrix(info) {
  const size = info.v * 4 + 17;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r * size + c] = dark ? 1 : 0;
    isFunction[r * size + c] = 1;
  };

  // Finder patterns + 1-module white separator
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns (skip only the 3 corners occupied by finder patterns)
  const coords = info.align;
  const last = coords.length - 1;
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = coords[i];
      const cc = coords[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // Dark module

  // Version info (V7+)
  if (info.v >= 7) {
    const bits = computeVersionBits(info.v);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((bits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunction };
}

function writeFormatInfo(modules, size, maskPattern) {
  const bits = computeFormatBits(maskPattern);
  // Top-left around finder
  for (let i = 0; i <= 5; i++) modules[8 * size + i] = (bits >>> (14 - i)) & 1;
  modules[8 * size + 7] = (bits >>> 8) & 1;
  modules[8 * size + 8] = (bits >>> 7) & 1;
  modules[7 * size + 8] = (bits >>> 6) & 1;
  for (let i = 0; i <= 5; i++) modules[(5 - i) * size + 8] = (bits >>> (5 - i)) & 1;
  // Bottom-left & top-right
  for (let i = 0; i < 7; i++) modules[(size - 1 - i) * size + 8] = (bits >>> (14 - i)) & 1;
  for (let i = 0; i < 8; i++) modules[8 * size + (size - 8 + i)] = (bits >>> (7 - i)) & 1;
}

function maskBit(pattern, r, c) {
  switch (pattern) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function placeDataWithMask(base, codewords, maskPattern) {
  const { size, isFunction } = base;
  const modules = new Uint8Array(base.modules);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        const idx = r * size + c;
        if (isFunction[idx]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = Boolean((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
          bitIdx++;
        }
        if (maskBit(maskPattern, r, c)) dark = !dark;
        modules[idx] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }
  writeFormatInfo(modules, size, maskPattern);
  return modules;
}

function penaltyScore(modules, size) {
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < size; r++) {
    let runColor = -1;
    let runLen = 0;
    for (let c = 0; c < size; c++) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = v;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = -1;
    let runLen = 0;
    for (let r = 0; r < size; r++) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = v;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns flanked by 4 light modules
  const matchFinderLike = (getVal, len) => {
    for (let i = 0; i <= len - 11; i++) {
      const p1 =
        getVal(i) === 1 &&
        getVal(i + 1) === 0 &&
        getVal(i + 2) === 1 &&
        getVal(i + 3) === 1 &&
        getVal(i + 4) === 1 &&
        getVal(i + 5) === 0 &&
        getVal(i + 6) === 1 &&
        getVal(i + 7) === 0 &&
        getVal(i + 8) === 0 &&
        getVal(i + 9) === 0 &&
        getVal(i + 10) === 0;
      const p2 =
        getVal(i) === 0 &&
        getVal(i + 1) === 0 &&
        getVal(i + 2) === 0 &&
        getVal(i + 3) === 0 &&
        getVal(i + 4) === 1 &&
        getVal(i + 5) === 0 &&
        getVal(i + 6) === 1 &&
        getVal(i + 7) === 1 &&
        getVal(i + 8) === 1 &&
        getVal(i + 9) === 0 &&
        getVal(i + 10) === 1;
      if (p1 || p2) score += 40;
    }
  };
  for (let r = 0; r < size; r++) matchFinderLike((c) => modules[r * size + c], size);
  for (let c = 0; c < size; c++) matchFinderLike((r) => modules[r * size + c], size);

  // Rule 4: dark module ratio balance
  let darkCount = 0;
  for (let i = 0; i < modules.length; i++) if (modules[i]) darkCount++;
  const pct = (darkCount * 100) / modules.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

/**
 * Create a standard ISO/IEC 18004 QR matrix (Level L, Byte mode).
 * @param {string} text
 * @returns {{ version: number, size: number, data: Uint8Array, get: (r: number, c: number) => boolean }}
 */
export function createQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const info = selectVersion(bytes.length);
  const dataCw = encodeDataCodewords(bytes, info);
  const finalCw = buildFinalCodewords(dataCw, info);
  const base = setupBaseMatrix(info);

  let bestModules = null;
  let bestScore = Infinity;
  for (let pattern = 0; pattern < 8; pattern++) {
    const candidate = placeDataWithMask(base, finalCw, pattern);
    const s = penaltyScore(candidate, base.size);
    if (s < bestScore) {
      bestScore = s;
      bestModules = candidate;
    }
  }
  const size = base.size;
  return {
    version: info.v,
    size,
    data: bestModules,
    get(r, c) {
      if (r < 0 || c < 0 || r >= size || c >= size) return false;
      return Boolean(bestModules[r * size + c]);
    },
  };
}

/**
 * Render a compact UTF-8 half-block QR string for terminal / sidebar panels.
 */
export function renderQrHalfBlock(text, margin = 1) {
  const qr = createQrMatrix(text);
  const total = qr.size + margin * 2;
  const dark = (r, c) => qr.get(r - margin, c - margin);
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = dark(r, c);
      const bot = r + 1 < total ? dark(r + 1, c) : false;
      line += top && bot ? '█' : top ? '▀' : bot ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Render a crisp, minimal-path SVG QR image (zero external dependencies).
 */
export function renderQrSvg(text, { margin = 2, width = 260 } = {}) {
  const qr = createQrMatrix(text);
  const total = qr.size + margin * 2;
  const parts = [];
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (!qr.get(r, c)) {
        c++;
        continue;
      }
      const start = c;
      while (c < qr.size && qr.get(r, c)) c++;
      parts.push(`M${start + margin} ${r + margin}h${c - start}v1h-${c - start}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#000000" d="${parts.join('')}"/></svg>`;
}
