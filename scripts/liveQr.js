// scripts/liveQr.js
// Self-contained QR Code SVG generator (ISO/IEC 18004, Byte mode, Error Correction Level L, Versions 1-8).
// Keeps join invite QR codes 100% client-side and offline-safe with zero external requests.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
        EXP[i] = EXP[i - 255];
    }
})();

function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
}

function getRsGenerator(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
        const next = new Array(poly.length + 1).fill(0);
        const factor = EXP[i];
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], factor);
        }
        poly = next;
    }
    return poly;
}

function computeRsEc(dataBytes, ecLen) {
    const gen = getRsGenerator(ecLen);
    const res = new Uint8Array(dataBytes.length + ecLen);
    res.set(dataBytes);
    for (let i = 0; i < dataBytes.length; i++) {
        const coef = res[i];
        if (coef !== 0) {
            for (let j = 1; j < gen.length; j++) {
                res[i + j] ^= gfMul(gen[j], coef);
            }
        }
    }
    return res.slice(dataBytes.length);
}

// Version specs for ECC Level L (Byte mode, 8-bit char count for versions 1-8)
const VERSION_SPECS = [
    null,
    { version: 1, size: 21, totalBytes: 26, dataBytes: 19, ecPerBlock: 7, blocks: 1, align: [], remBits: 0 },
    { version: 2, size: 25, totalBytes: 44, dataBytes: 34, ecPerBlock: 10, blocks: 1, align: [6, 18], remBits: 7 },
    { version: 3, size: 29, totalBytes: 70, dataBytes: 55, ecPerBlock: 15, blocks: 1, align: [6, 22], remBits: 7 },
    { version: 4, size: 33, totalBytes: 100, dataBytes: 80, ecPerBlock: 20, blocks: 1, align: [6, 26], remBits: 7 },
    { version: 5, size: 37, totalBytes: 134, dataBytes: 108, ecPerBlock: 26, blocks: 1, align: [6, 30], remBits: 7 },
    { version: 6, size: 41, totalBytes: 172, dataBytes: 136, ecPerBlock: 18, blocks: 2, align: [6, 34], remBits: 7 },
    { version: 7, size: 45, totalBytes: 196, dataBytes: 156, ecPerBlock: 20, blocks: 2, align: [6, 22, 38], remBits: 0 },
    { version: 8, size: 49, totalBytes: 242, dataBytes: 194, ecPerBlock: 24, blocks: 2, align: [6, 24, 42], remBits: 0 }
];

function selectVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS.length; v++) {
        // 4 bits mode + 8 bits length = 12 bits + 4 bits terminator => payload fits if byteLen <= dataBytes - 2
        if (byteLen <= VERSION_SPECS[v].dataBytes - 2) {
            return VERSION_SPECS[v];
        }
    }
    throw new Error(`QR payload too long (${byteLen} bytes, max 192).`);
}

function buildCodewords(utf8Bytes, spec) {
    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) {
            bits.push((val >> i) & 1);
        }
    };

    // Byte mode indicator (0100) + 8-bit character count
    pushBits(0b0100, 4);
    pushBits(utf8Bytes.length, 8);
    for (const b of utf8Bytes) {
        pushBits(b, 8);
    }

    const totalDataBits = spec.dataBytes * 8;
    const terminatorLen = Math.min(4, totalDataBits - bits.length);
    for (let i = 0; i < terminatorLen; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
        dataCodewords.push(byte);
    }

    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (dataCodewords.length < spec.dataBytes) {
        dataCodewords.push(padBytes[padIdx % 2]);
        padIdx++;
    }

    const blockDataLen = Math.floor(spec.dataBytes / spec.blocks);
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < spec.blocks; b++) {
        const block = Uint8Array.from(dataCodewords.slice(offset, offset + blockDataLen));
        offset += blockDataLen;
        dataBlocks.push(block);
        ecBlocks.push(computeRsEc(block, spec.ecPerBlock));
    }

    const finalCodewords = [];
    for (let i = 0; i < blockDataLen; i++) {
        for (let b = 0; b < spec.blocks; b++) {
            finalCodewords.push(dataBlocks[b][i]);
        }
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
        for (let b = 0; b < spec.blocks; b++) {
            finalCodewords.push(ecBlocks[b][i]);
        }
    }
    return finalCodewords;
}

function calcFormatInfo(maskId) {
    // ECC Level L = 01
    const data = (0b01 << 3) | maskId;
    let d = data << 10;
    const poly = 0b10100110111;
    for (let i = 4; i >= 0; i--) {
        if ((d >> (i + 10)) & 1) {
            d ^= poly << i;
        }
    }
    return ((data << 10) | d) ^ 0b101010000010010;
}

function calcVersionInfo(version) {
    let d = version << 12;
    const poly = 0b1111100100101;
    for (let i = 5; i >= 0; i--) {
        if ((d >> (i + 12)) & 1) {
            d ^= poly << i;
        }
    }
    return (version << 12) | d;
}

function drawFinder(grid, isFunc, top, left) {
    const size = grid.length;
    for (let dy = -1; dy <= 7; dy++) {
        for (let dx = -1; dx <= 7; dx++) {
            const y = top + dy;
            const x = left + dx;
            if (y < 0 || y >= size || x < 0 || x >= size) continue;
            const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
            const dark = inOuter && (
                dy === 0 || dy === 6 || dx === 0 || dx === 6 ||
                (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4)
            );
            grid[y][x] = dark ? 1 : 0;
            isFunc[y][x] = true;
        }
    }
}

function drawAlignment(grid, isFunc, cy, cx) {
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
            grid[cy + dy][cx + dx] = dark ? 1 : 0;
            isFunc[cy + dy][cx + dx] = true;
        }
    }
}

function drawFormatBits(grid, isFunc, maskId) {
    const size = grid.length;
    const fmt = calcFormatInfo(maskId);
    const setFn = (y, x, bit) => {
        grid[y][x] = bit;
        isFunc[y][x] = true;
    };

    for (let i = 0; i <= 5; i++) setFn(8, i, (fmt >> (14 - i)) & 1);
    setFn(8, 7, (fmt >> 8) & 1);
    setFn(8, 8, (fmt >> 7) & 1);
    setFn(7, 8, (fmt >> 6) & 1);
    for (let i = 9; i <= 14; i++) setFn(14 - i, 8, (fmt >> (14 - i)) & 1);

    for (let i = 0; i <= 6; i++) setFn(size - 1 - i, 8, (fmt >> (14 - i)) & 1);
    setFn(size - 8, 8, 1); // Dark module
    for (let i = 7; i <= 14; i++) setFn(8, size - 15 + i, (fmt >> (14 - i)) & 1);
}

function drawVersionBits(grid, isFunc, version) {
    if (version < 7) return;
    const size = grid.length;
    const vBits = calcVersionInfo(version);
    for (let i = 0; i < 18; i++) {
        const bit = (vBits >> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        grid[a][b] = bit;
        isFunc[a][b] = true;
        grid[b][a] = bit;
        isFunc[b][a] = true;
    }
}

function penaltyScore(grid) {
    const n = grid.length;
    let penalty = 0;

    // Rule 1: Runs of >= 5 same-color modules in rows & cols
    for (let r = 0; r < n; r++) {
        let runRow = 1;
        let runCol = 1;
        for (let c = 1; c < n; c++) {
            if (grid[r][c] === grid[r][c - 1]) {
                runRow++;
            } else {
                if (runRow >= 5) penalty += 3 + (runRow - 5);
                runRow = 1;
            }
            if (grid[c][r] === grid[c - 1][r]) {
                runCol++;
            } else {
                if (runCol >= 5) penalty += 3 + (runCol - 5);
                runCol = 1;
            }
        }
        if (runRow >= 5) penalty += 3 + (runRow - 5);
        if (runCol >= 5) penalty += 3 + (runCol - 5);
    }

    // Rule 2: 2x2 blocks
    for (let r = 0; r < n - 1; r++) {
        for (let c = 0; c < n - 1; c++) {
            const v = grid[r][c];
            if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
                penalty += 3;
            }
        }
    }

    // Rule 3: Finder-like 1:1:3:1:1 patterns
    for (let r = 0; r < n; r++) {
        for (let c = 0; c <= n - 7; c++) {
            const rowMatch = grid[r][c] === 1 && grid[r][c + 1] === 0 && grid[r][c + 2] === 1 &&
                grid[r][c + 3] === 1 && grid[r][c + 4] === 1 && grid[r][c + 5] === 0 && grid[r][c + 6] === 1;
            if (rowMatch) penalty += 40;
            const colMatch = grid[c][r] === 1 && grid[c + 1][r] === 0 && grid[c + 2][r] === 1 &&
                grid[c + 3][r] === 1 && grid[c + 4][r] === 1 && grid[c + 5][r] === 0 && grid[c + 6][r] === 1;
            if (colMatch) penalty += 40;
        }
    }

    // Rule 4: Dark balance
    let darkCount = 0;
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (grid[r][c] === 1) darkCount++;
        }
    }
    const pct = (darkCount * 100) / (n * n);
    penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return penalty;
}

const MASK_FNS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

export function encodeQrMatrix(text) {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(String(text || ''));
    const spec = selectVersion(bytes.length);
    const codewords = buildCodewords(bytes, spec);

    const n = spec.size;
    const baseGrid = Array.from({ length: n }, () => new Uint8Array(n));
    const isFunc = Array.from({ length: n }, () => new Array(n).fill(false));

    drawFinder(baseGrid, isFunc, 0, 0);
    drawFinder(baseGrid, isFunc, 0, n - 7);
    drawFinder(baseGrid, isFunc, n - 7, 0);

    for (const cy of spec.align) {
        for (const cx of spec.align) {
            if (isFunc[cy][cx]) continue;
            drawAlignment(baseGrid, isFunc, cy, cx);
        }
    }

    for (let i = 8; i < n - 8; i++) {
        baseGrid[6][i] = i % 2 === 0 ? 1 : 0;
        isFunc[6][i] = true;
        baseGrid[i][6] = i % 2 === 0 ? 1 : 0;
        isFunc[i][6] = true;
    }

    drawVersionBits(baseGrid, isFunc, spec.version);
    drawFormatBits(baseGrid, isFunc, 0);

    // Place data + EC bits in zigzag upward/downward columns
    const bitStream = [];
    for (const cw of codewords) {
        for (let b = 7; b >= 0; b--) bitStream.push((cw >> b) & 1);
    }
    for (let i = 0; i < spec.remBits; i++) bitStream.push(0);

    let bitIdx = 0;
    let upward = true;
    for (let right = n - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let step = 0; step < n; step++) {
            const r = upward ? n - 1 - step : step;
            for (const c of [right, right - 1]) {
                if (!isFunc[r][c]) {
                    baseGrid[r][c] = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
                }
            }
        }
        upward = !upward;
    }

    let bestGrid = null;
    let bestScore = Infinity;

    for (let maskId = 0; maskId < MASK_FNS.length; maskId++) {
        const candidate = baseGrid.map((row) => Uint8Array.from(row));
        const fn = MASK_FNS[maskId];
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (!isFunc[r][c] && fn(r, c)) {
                    candidate[r][c] ^= 1;
                }
            }
        }
        const dummyFunc = isFunc.map((row) => [...row]);
        drawFormatBits(candidate, dummyFunc, maskId);
        const score = penaltyScore(candidate);
        if (score < bestScore) {
            bestScore = score;
            bestGrid = candidate;
        }
    }

    return bestGrid;
}

export function generateQrSvg(text, { size = 160, quietZone = 3 } = {}) {
    const matrix = encodeQrMatrix(text);
    const n = matrix.length;
    const total = n + quietZone * 2;
    let pathD = '';
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (matrix[r][c] === 1) {
                pathD += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
            }
        }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Live quiz invite QR code"><rect width="${total}" height="${total}" fill="#ffffff" rx="2"/><path d="${pathD}" fill="#0f172a"/></svg>`;
}
