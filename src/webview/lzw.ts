/**
 * LZW as TIFF stores it (compression 5): codes of 9 to 12 bits, most significant
 * bit first, which widen one code early, as libtiff writes and reads them.
 *
 * Replaces geotiff.js' decoder, which goes wrong once a stream fills the code
 * table (its table holds 4093 codes; the 12-bit codes reach 4095, and libtiff and
 * imagecodecs write streams that use them), and which builds its output a byte
 * at a time in a JavaScript array.
 */
import { BaseDecoder } from 'geotiff';

const CLEAR = 256;
const END = 257;
const FIRST = 258;
const TABLE_SIZE = 4096;

/**
 * Decodes an LZW stream. `expected` is the decoded size if known (a whole tile or
 * strip): the output is allocated once at that size. A stream that ends without
 * its end code yields what it holds, as libtiff and geotiff.js do.
 */
export function decodeLzw(input: Uint8Array, expected = 0): Uint8Array {
  // Each code's string: the code it extends, its last byte, its first byte, its length.
  const prefix = new Uint16Array(TABLE_SIZE);
  const last = new Uint8Array(TABLE_SIZE);
  const head = new Uint8Array(TABLE_SIZE);
  const length = new Uint16Array(TABLE_SIZE);
  for (let i = 0; i < 256; i++) {
    last[i] = i;
    head[i] = i;
    length[i] = 1;
  }
  let out = new Uint8Array(Math.max(expected, 4096));
  let pos = 0;
  const reserve = (bytes: number) => {
    if (pos + bytes > out.length) {
      const grown = new Uint8Array(Math.max(out.length * 2, pos + bytes));
      grown.set(out.subarray(0, pos));
      out = grown;
    }
  };

  let next = FIRST;
  let width = 9;
  let previous = -1;
  let bits = 0;
  let count = 0;
  let at = 0;
  for (;;) {
    while (count < width && at < input.length) {
      bits = ((bits << 8) | input[at++]) & 0xffffff;
      count += 8;
    }
    if (count < width) {
      break; // the stream ends without an end code
    }
    count -= width;
    const code = (bits >>> count) & ((1 << width) - 1);
    if (code === END) {
      break;
    }
    if (code === CLEAR) {
      next = FIRST;
      width = 9;
      previous = -1;
      continue;
    }
    if (previous < 0) {
      // The first code after a clear code is a single byte.
      if (code > 255) {
        throw new Error(`LZW: code ${code} follows a clear code.`);
      }
      reserve(1);
      out[pos++] = code;
      previous = code;
      continue;
    }
    let n: number;
    if (code < next) {
      // A string in the table; the new entry is the previous string and its first byte.
      n = length[code];
      reserve(n);
      for (let i = pos + n - 1, c = code; i >= pos; i--, c = prefix[c]) out[i] = last[c];
      if (next < TABLE_SIZE) {
        prefix[next] = previous;
        last[next] = head[code];
        head[next] = head[previous];
        length[next] = length[previous] + 1;
        next++;
      }
    } else if (code === next && next < TABLE_SIZE) {
      // The entry being defined: the previous string and its own first byte.
      n = length[previous] + 1;
      reserve(n);
      for (let i = pos + n - 2, c = previous; i >= pos; i--, c = prefix[c]) out[i] = last[c];
      out[pos + n - 1] = head[previous];
      prefix[next] = previous;
      last[next] = head[previous];
      head[next] = head[previous];
      length[next] = n;
      next++;
    } else {
      throw new Error(`LZW: code ${code} is not in the table (${next} codes).`);
    }
    pos += n;
    previous = code;
    // Codes widen when the table is one short of the current width's capacity.
    if (next + 1 >= 1 << width && width < 12) {
      width++;
    }
  }
  return pos === out.length ? out : out.slice(0, pos);
}

/** What says how large a decoded tile or strip is. */
export interface BlockLayout {
  tileWidth: number;
  tileHeight: number;
  planarConfiguration: number;
  bitsPerSample: number | ArrayLike<number>;
}

/** The decoded size of a whole tile or strip, in bytes (a last strip may hold fewer rows). */
export function blockBytes(p: BlockLayout): number {
  const bits = typeof p.bitsPerSample === 'number' ? [p.bitsPerSample] : Array.from(p.bitsPerSample ?? []);
  const pixelBits = p.planarConfiguration === 2 ? (bits[0] ?? 8) : bits.reduce((sum, b) => sum + b, 0) || 8;
  return Math.ceil((p.tileWidth * pixelBits) / 8) * p.tileHeight;
}

export class LzwDecoder extends BaseDecoder {
  decodeBlock(buffer: ArrayBufferLike): ArrayBufferLike {
    const expected = blockBytes(this.parameters as unknown as BlockLayout);
    return decodeLzw(new Uint8Array(buffer), Number.isFinite(expected) ? expected : 0).buffer;
  }
}
