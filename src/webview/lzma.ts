/**
 * LZMA (compression 34925). libtiff stores each tile or strip as an .xz stream,
 * as liblzma writes it: LZMA2 data, after a Delta filter whose distance is the
 * sample size, and no check; imagecodecs (tifffile) and Python's lzma write
 * LZMA2 alone, with a CRC-64. The container, Delta and LZMA2 are decoded here,
 * after the .xz file format specification (1.2.1) and the LZMA SDK. The filters
 * for executable code (BCJ), which no TIFF writer uses, are not supported.
 */
import { BaseDecoder } from 'geotiff';
import { blockBytes, type BlockLayout } from './lzw';

const FILTER_DELTA = 0x03;
const FILTER_LZMA2 = 0x21;
const CHECK_CRC32 = 0x01;
const CHECK_CRC64 = 0x04;
/** The size of the check of each check type, in bytes. */
const CHECK_SIZES = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

function fail(why: string): never {
  throw new Error(`LZMA: ${why}.`);
}

// ---------------------------------------------------------------------------
// Checks

const CRC32_TABLE = new Int32Array(256);
/** CRC-64 (ECMA-182, reflected, as .xz uses it), in halves. */
const CRC64_LOW = new Int32Array(256);
const CRC64_HIGH = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  CRC32_TABLE[i] = c;
  let low = i;
  let high = 0;
  for (let k = 0; k < 8; k++) {
    const carry = low & 1;
    low = (low >>> 1) | (high << 31);
    high >>>= 1;
    if (carry) {
      low ^= 0xd7870f42;
      high ^= 0xc96c5795;
    }
  }
  CRC64_LOW[i] = low;
  CRC64_HIGH[i] = high;
}

export function crc32(data: Uint8Array, start = 0, end = data.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = (c >>> 8) ^ CRC32_TABLE[(c ^ data[i]) & 0xff];
  return ~c >>> 0;
}

/** CRC-64 of .xz: its low and high 32 bits. */
export function crc64(data: Uint8Array, start = 0, end = data.length): [number, number] {
  let low = -1;
  let high = -1;
  for (let i = start; i < end; i++) {
    const t = (low ^ data[i]) & 0xff;
    low = ((low >>> 8) | (high << 24)) ^ CRC64_LOW[t];
    high = (high >>> 8) ^ CRC64_HIGH[t];
  }
  return [~low >>> 0, ~high >>> 0];
}

function uint32(data: Uint8Array, at: number): number {
  return (data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (data[at + 3] << 24)) >>> 0;
}

function isStreamHeader(data: Uint8Array, at: number): boolean {
  return (
    at + 6 <= data.length &&
    data[at] === 0xfd &&
    data[at + 1] === 0x37 &&
    data[at + 2] === 0x7a &&
    data[at + 3] === 0x58 &&
    data[at + 4] === 0x5a &&
    data[at + 5] === 0x00
  );
}

// ---------------------------------------------------------------------------
// Where each probability of LZMA is, in one array.

const STATES = 12;
const IS_MATCH = 0; // [state][position state]
const IS_REP = IS_MATCH + (STATES << 4); // [state]
const IS_REP_G0 = IS_REP + STATES;
const IS_REP_G1 = IS_REP_G0 + STATES;
const IS_REP_G2 = IS_REP_G1 + STATES;
const IS_REP0_LONG = IS_REP_G2 + STATES; // [state][position state]
const DIST_SLOT = IS_REP0_LONG + (STATES << 4); // [length state][slot]: 4 × 64
const DIST_SPECIAL = DIST_SLOT + 256; // distances of slots 4 to 13: 128 - 14
const ALIGN = DIST_SPECIAL + 114; // the low 4 bits of longer distances
// Lengths: choice, choice 2, low [position state][8], middle [position state][8], high [256].
const MATCH_LENGTH = ALIGN + 16;
const REP_LENGTH = MATCH_LENGTH + 514;
const LITERAL = REP_LENGTH + 514; // 0x300 for each literal state
const PROBABILITIES = LITERAL + (0x300 << 4); // lc + lp is at most 4 in LZMA2

/**
 * Decodes the .xz stream of a block into `out`, at most `out.length` bytes, as
 * libtiff does: data beyond that is left, and less fills only the start. Streams
 * may follow one another; anything else after the first is ignored.
 */
class XzDecoder {
  private readonly probabilities = new Uint16Array(PROBABILITIES);
  private at = 0;
  private pos = 0;
  /** Where the dictionary starts in `out`: what comes before is out of reach. */
  private base = 0;
  /** Set when the data holds more than `out` has room for: decoding stops there. */
  private full = false;
  // The range decoder.
  private range = 0;
  private code = 0;
  // LZMA's state, kept from one chunk to the next.
  private lc = 0;
  private lp = 0;
  private pb = 0;
  private state = 0;
  private rep0 = 0;
  private rep1 = 0;
  private rep2 = 0;
  private rep3 = 0;

  constructor(
    private readonly input: Uint8Array,
    private readonly out: Uint8Array,
  ) {}

  /** The number of bytes decoded. */
  decode(): number {
    if (!isStreamHeader(this.input, 0)) fail('a block is not an .xz stream');
    for (;;) {
      this.stream();
      if (this.full) break;
      // Stream padding (null bytes, in fours), then another stream, or the end.
      let at = this.at;
      while (at < this.input.length && this.input[at] === 0) at++;
      if ((at - this.at) % 4 !== 0 || !isStreamHeader(this.input, at)) break;
      this.at = at;
    }
    return this.pos;
  }

  private need(bytes: number): void {
    if (this.at + bytes > this.input.length) fail('the data ends early');
  }

  /** A variable-length integer of .xz, read before `end`. */
  private number(end: number): number {
    let value = 0;
    for (let i = 0; i < 9; i++) {
      if (this.at >= end) fail('the data is damaged');
      const byte = this.input[this.at++];
      value += (byte & 0x7f) * 2 ** (7 * i);
      if (byte < 0x80) {
        if (byte === 0 && i > 0) fail('the data is damaged');
        return value;
      }
    }
    fail('the data is damaged');
  }

  private stream(): void {
    const { input } = this;
    const start = this.at;
    this.need(12);
    const flags = input[start + 7];
    if (input[start + 6] !== 0 || flags > 0x0f) fail('the stream has unknown flags');
    if (crc32(input, start + 6, start + 8) !== uint32(input, start + 8)) fail('the stream header is damaged');
    this.at = start + 12;
    // Each block's unpadded and uncompressed sizes, to compare with the index.
    const records: number[] = [];
    for (;;) {
      this.need(1);
      if (input[this.at] === 0) break;
      this.block(flags, records);
      if (this.full) return;
    }
    const indexSize = this.index(records);
    this.need(12);
    const at = this.at;
    if (
      crc32(input, at + 4, at + 10) !== uint32(input, at) ||
      uint32(input, at + 4) !== indexSize / 4 - 1 ||
      input[at + 8] !== 0 ||
      input[at + 9] !== flags ||
      input[at + 10] !== 0x59 ||
      input[at + 11] !== 0x5a
    ) {
      fail('the stream footer is damaged');
    }
    this.at = at + 12;
  }

  private block(check: number, records: number[]): void {
    const { input, out } = this;
    const start = this.at;
    const headerSize = (input[start] + 1) * 4;
    this.need(headerSize);
    const headerEnd = start + headerSize - 4;
    if (crc32(input, start, headerEnd) !== uint32(input, headerEnd)) fail('a block header is damaged');
    const flags = input[start + 1];
    if (flags & 0x3c) fail('a block has unknown flags');
    this.at = start + 2;
    const compressedSize = flags & 0x40 ? this.number(headerEnd) : -1;
    const uncompressedSize = flags & 0x80 ? this.number(headerEnd) : -1;
    // Filters in the order they were applied: any Delta filters, then LZMA2.
    const deltas: number[] = [];
    const filters = (flags & 0x03) + 1;
    for (let i = 0; i < filters; i++) {
      const id = this.number(headerEnd);
      const size = this.number(headerEnd);
      if (this.at + size > headerEnd) fail('a block header is damaged');
      const last = i === filters - 1;
      if (id === FILTER_LZMA2 && last && size === 1) {
        if (input[this.at] > 40) fail('the dictionary size is not valid');
      } else if (id === FILTER_DELTA && !last && size === 1) {
        deltas.push(input[this.at] + 1);
      } else {
        fail(`filter 0x${id.toString(16)} is not supported${last ? '' : ' (only Delta and LZMA2 are)'}`);
      }
      this.at += size;
    }
    for (; this.at < headerEnd; this.at++) if (input[this.at] !== 0) fail('a block header is damaged');
    this.at = headerEnd + 4;

    const dataStart = this.at;
    const outStart = this.pos;
    this.lzma2();
    for (let i = deltas.length - 1; i >= 0; i--) {
      const distance = deltas[i];
      for (let j = outStart + distance; j < this.pos; j++) out[j] += out[j - distance];
    }
    if (this.full) return;

    const compressed = this.at - dataStart;
    const uncompressed = this.pos - outStart;
    if ((compressedSize >= 0 && compressed !== compressedSize) || (uncompressedSize >= 0 && uncompressed !== uncompressedSize)) {
      fail('a block is not the size its header says');
    }
    while ((this.at - start) % 4 !== 0) {
      this.need(1);
      if (input[this.at++] !== 0) fail('the data is damaged');
    }
    const checkSize = CHECK_SIZES[check];
    this.need(checkSize);
    if (check === CHECK_CRC32) {
      if (crc32(out, outStart, this.pos) !== uint32(input, this.at)) fail('a block fails its check (CRC-32)');
    } else if (check === CHECK_CRC64) {
      const [low, high] = crc64(out, outStart, this.pos);
      if (low !== uint32(input, this.at) || high !== uint32(input, this.at + 4)) fail('a block fails its check (CRC-64)');
    }
    // (SHA-256, of check type 0x0a, is not verified.)
    this.at += checkSize;
    records.push(headerSize + compressed + checkSize, uncompressed);
  }

  /** Reads the index, which must list the blocks read; its size. */
  private index(records: number[]): number {
    const { input } = this;
    const start = this.at++;
    if (this.number(input.length) * 2 !== records.length) fail('the index does not match the blocks');
    for (const record of records) {
      if (this.number(input.length) !== record) fail('the index does not match the blocks');
    }
    while ((this.at - start) % 4 !== 0) {
      this.need(1);
      if (input[this.at++] !== 0) fail('the index is damaged');
    }
    this.need(4);
    if (crc32(input, start, this.at) !== uint32(input, this.at)) fail('the index is damaged');
    this.at += 4;
    return this.at - start;
  }

  // -------------------------------------------------------------------------
  // LZMA2: chunks of LZMA data, or stored bytes.

  private lzma2(): void {
    const { input, out } = this;
    let needDictionaryReset = true;
    let needProperties = true;
    for (;;) {
      this.need(1);
      const control = input[this.at++];
      if (control === 0x00) return;
      if (control >= 0xe0 || control === 0x01) {
        needProperties = true;
        needDictionaryReset = false;
        this.base = this.pos;
      } else if (needDictionaryReset) {
        fail('the data is damaged');
      }
      if (control >= 0x80) {
        this.need(4);
        const unpacked = (control & 0x1f) * 0x10000 + input[this.at] * 0x100 + input[this.at + 1] + 1;
        const packed = input[this.at + 2] * 0x100 + input[this.at + 3] + 1;
        this.at += 4;
        if (control >= 0xc0) {
          this.need(1);
          this.properties(input[this.at++]);
          needProperties = false;
          this.resetState();
        } else if (needProperties) {
          fail('the data is damaged');
        } else if (control >= 0xa0) {
          this.resetState();
        }
        this.need(packed);
        this.chunk(this.at + packed, this.pos + unpacked);
        if (this.full) return;
      } else {
        if (control > 0x02) fail('the data is damaged');
        this.need(2);
        const size = input[this.at] * 0x100 + input[this.at + 1] + 1;
        this.at += 2;
        this.need(size);
        const n = Math.min(size, out.length - this.pos);
        out.set(input.subarray(this.at, this.at + n), this.pos);
        this.pos += n;
        this.at += size;
        if (n < size) {
          this.full = true;
          return;
        }
      }
    }
  }

  private properties(byte: number): void {
    if (byte >= 9 * 5 * 5) fail('the data is damaged');
    this.lc = byte % 9;
    this.lp = Math.floor(byte / 9) % 5;
    this.pb = Math.floor(byte / 45);
    if (this.lc + this.lp > 4) fail('the data is damaged');
  }

  private resetState(): void {
    this.probabilities.fill(1024);
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }

  /** Decodes an LZMA chunk, which ends at `end` in the input and at `stop` in the output. */
  private chunk(end: number, stop: number): void {
    const { input, out } = this;
    const start = this.at;
    if (end - start < 5 || input[start] !== 0) fail('the data is damaged');
    this.range = 0xffffffff;
    this.code = ((input[start + 1] << 24) | (input[start + 2] << 16) | (input[start + 3] << 8) | input[start + 4]) >>> 0;
    this.at = start + 5;

    const { lc, base } = this;
    const literalMask = (1 << this.lp) - 1;
    const positionMask = (1 << this.pb) - 1;
    const limit = Math.min(stop, out.length);
    let { state, rep0, rep1, rep2, rep3, pos } = this;
    while (pos < limit) {
      const positionState = (pos - base) & positionMask;
      if (this.bit(IS_MATCH + (state << 4) + positionState) === 0) {
        const previous = pos > base ? out[pos - 1] : 0;
        const literal = LITERAL + 0x300 * ((((pos - base) & literalMask) << lc) + (previous >>> (8 - lc)));
        let symbol = 1;
        if (state >= 7) {
          // After a match, the byte at the last distance guides the first bits.
          let match = out[pos - rep0 - 1];
          do {
            const matchBit = (match >>> 7) & 1;
            match <<= 1;
            const bit = this.bit(literal + 0x100 + (matchBit << 8) + symbol);
            symbol = (symbol << 1) | bit;
            if (bit !== matchBit) break;
          } while (symbol < 0x100);
        }
        while (symbol < 0x100) symbol = (symbol << 1) | this.bit(literal + symbol);
        out[pos++] = symbol;
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let length: number;
      if (this.bit(IS_REP + state) === 0) {
        // A match at a new distance.
        length = this.length(MATCH_LENGTH, positionState);
        state = state < 7 ? 7 : 10;
        rep3 = rep2;
        rep2 = rep1;
        rep1 = rep0;
        rep0 = this.distance(length);
      } else {
        if (this.bit(IS_REP_G0 + state) === 0) {
          if (this.bit(IS_REP0_LONG + (state << 4) + positionState) === 0) {
            // One byte at the last distance.
            if (rep0 >= pos - base) fail('the data is damaged');
            state = state < 7 ? 9 : 11;
            out[pos] = out[pos - rep0 - 1];
            pos++;
            continue;
          }
        } else {
          let distance: number;
          if (this.bit(IS_REP_G1 + state) === 0) {
            distance = rep1;
          } else {
            if (this.bit(IS_REP_G2 + state) === 0) {
              distance = rep2;
            } else {
              distance = rep3;
              rep3 = rep2;
            }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = distance;
        }
        length = this.length(REP_LENGTH, positionState);
        state = state < 7 ? 8 : 11;
      }
      // (This refuses the end marker too, which LZMA2 does not use.)
      if (rep0 >= pos - base || length > stop - pos) fail('the data is damaged');
      const n = Math.min(length, limit - pos);
      const from = pos - rep0 - 1;
      if (n > 32 && rep0 >= n) {
        out.copyWithin(pos, from, from + n);
      } else {
        for (let i = 0; i < n; i++) out[pos + i] = out[from + i];
      }
      pos += n;
    }
    this.state = state;
    this.rep0 = rep0;
    this.rep1 = rep1;
    this.rep2 = rep2;
    this.rep3 = rep3;
    this.pos = pos;
    if (pos < stop) {
      this.full = true;
      return;
    }
    if (this.at !== end || this.code !== 0) fail('the data is damaged');
  }

  // -------------------------------------------------------------------------
  // The range decoder. `range` and `code` are unsigned 32-bit integers, held as numbers.

  private bit(index: number): number {
    const p = this.probabilities[index];
    const bound = (this.range >>> 11) * p;
    let bit: number;
    if (this.code < bound) {
      this.range = bound;
      this.probabilities[index] = p + ((2048 - p) >>> 5);
      bit = 0;
    } else {
      this.range -= bound;
      this.code -= bound;
      this.probabilities[index] = p - (p >>> 5);
      bit = 1;
    }
    if (this.range < 0x1000000) {
      // Past the end of the input, the code becomes NaN, and the chunk fails at its end.
      this.range *= 256;
      this.code = this.code * 256 + this.input[this.at++];
    }
    return bit;
  }

  /** `bits` bits, most significant first, each with its probability in a tree at `offset`. */
  private tree(offset: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) m = (m << 1) | this.bit(offset + m);
    return m - (1 << bits);
  }

  /** As `tree`, least significant bit first. */
  private reverseTree(offset: number, bits: number): number {
    let m = 1;
    let result = 0;
    for (let i = 0; i < bits; i++) {
      const bit = this.bit(offset + m);
      m = (m << 1) | bit;
      result |= bit << i;
    }
    return result;
  }

  /** Bits of even probability. */
  private directBits(count: number): number {
    let result = 0;
    for (let i = 0; i < count; i++) {
      this.range = this.range >>> 1;
      let bit = 0;
      if (this.code >= this.range) {
        this.code -= this.range;
        bit = 1;
      }
      result = result * 2 + bit;
      if (this.range < 0x1000000) {
        this.range *= 256;
        this.code = this.code * 256 + this.input[this.at++];
      }
    }
    return result;
  }

  private length(offset: number, positionState: number): number {
    if (this.bit(offset) === 0) return 2 + this.tree(offset + 2 + (positionState << 3), 3);
    if (this.bit(offset + 1) === 0) return 10 + this.tree(offset + 130 + (positionState << 3), 3);
    return 18 + this.tree(offset + 258, 8);
  }

  /** A match's distance, less one. */
  private distance(length: number): number {
    const slot = this.tree(DIST_SLOT + ((length < 5 ? length - 2 : 3) << 6), 6);
    if (slot < 4) return slot;
    const direct = (slot >>> 1) - 1;
    const distance = (2 + (slot & 1)) * 2 ** direct;
    if (slot < 14) return distance + this.reverseTree(DIST_SPECIAL + distance - slot - 1, direct);
    return distance + this.directBits(direct - 4) * 16 + this.reverseTree(ALIGN, 4);
  }
}

/**
 * Decodes a block's .xz stream: `size` bytes at most (a whole tile or strip),
 * fewer if the stream holds fewer.
 */
export function decodeXz(input: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  const decoded = new XzDecoder(input, out).decode();
  return decoded === size ? out : out.slice(0, decoded);
}

export class LzmaDecoder extends BaseDecoder {
  decodeBlock(buffer: ArrayBufferLike): ArrayBufferLike {
    const size = blockBytes(this.parameters as unknown as BlockLayout);
    if (!Number.isSafeInteger(size) || size <= 0) fail('the size of a block is not known');
    const input = new Uint8Array(buffer);
    if (input.length === 0) {
      // Tiles that were never written (sparse files) read as zero.
      return new ArrayBuffer(size);
    }
    return decodeXz(input, size).buffer;
  }
}
