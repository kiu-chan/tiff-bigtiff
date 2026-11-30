/**
 * JPEG 2000 tiles and strips (compression 34712, and Aperio's 33003 / 33005),
 * decoded with OpenJPEG built for WebAssembly. The WebAssembly is loaded the
 * first time a file needs it.
 */
import OpenJPEGWASM, { type J2KDecoder } from '@cornerstonejs/codec-openjpeg/decodewasmjs';
import { BaseDecoder } from 'geotiff';

/** Aperio's JPEG 2000 with YCbCr components (the codestream does not convert them). */
const APERIO_YCBCR = 33003;
/** OpenJPEG's colour space after it converted subsampled YCbCr to RGB. */
const OPJ_CLRSPC_SRGB = 1;
/** Largest decoded block, in bytes (a corrupt header could ask for far more). */
const MAX_DECODED_BYTES = 512 * 1024 * 1024;

let loadWasm: (() => Promise<ArrayBuffer>) | undefined;
let wasm: Promise<ArrayBuffer> | undefined;
let instance: Promise<{ decoder: J2KDecoder; errors: string[] }> | undefined;

/** Where the decoder's WebAssembly comes from: fetched in the webview, read from disk in tests. */
export function setJpeg2000Wasm(load: () => Promise<ArrayBuffer>): void {
  loadWasm = load;
  wasm = undefined;
  instance = undefined;
}

function openJpeg(): Promise<{ decoder: J2KDecoder; errors: string[] }> {
  if (!instance) {
    const pending = (async () => {
      if (!loadWasm) {
        throw new Error('The JPEG 2000 decoder is not available.');
      }
      wasm ??= loadWasm();
      const wasmBinary = await wasm;
      // OpenJPEG reports problems as printed lines ("[ERROR] ..."); keep them.
      const errors: string[] = [];
      const print = (text: string) => {
        if (text.startsWith('[ERROR]')) errors.push(text.slice(7).trim());
      };
      const module = await OpenJPEGWASM({ wasmBinary: wasmBinary.slice(0), print, printErr: print });
      return { decoder: new module.J2KDecoder(), errors };
    })();
    pending.catch(() => {
      if (instance === pending) {
        instance = undefined;
        wasm = undefined;
      }
    });
    instance = pending;
  }
  return instance;
}

/** What the main header of a codestream says. */
export interface Jpeg2000Header {
  width: number;
  height: number;
  components: number;
  /** Bits per sample of the first component, and whether it is signed. */
  bits: number;
  signed: boolean;
  /** Wavelet decomposition levels: the most the size can be halved while decoding. */
  levels: number;
}

/** Reads the main header of a JPEG 2000 codestream, bare or in a JP2 file. */
export function readJpeg2000Header(bytes: Uint8Array): Jpeg2000Header | undefined {
  const u16 = (p: number) => (bytes[p] << 8) | bytes[p + 1];
  const u32 = (p: number) => ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
  let start = 0;
  if (!(bytes[0] === 0xff && bytes[1] === 0x4f)) {
    // A JP2 file: boxes, the codestream in "jp2c".
    start = -1;
    for (let p = 0; p + 8 <= bytes.length; ) {
      let length = u32(p);
      let header = 8;
      if (length === 1) {
        length = u32(p + 8) * 2 ** 32 + u32(p + 12);
        header = 16;
      } else if (length === 0) {
        length = bytes.length - p;
      }
      if (bytes[p + 4] === 0x6a && bytes[p + 5] === 0x70 && bytes[p + 6] === 0x32 && bytes[p + 7] === 0x63) {
        start = p + header;
        break;
      }
      if (length < header) return undefined;
      p += length;
    }
    if (start < 0 || bytes[start] !== 0xff || bytes[start + 1] !== 0x4f) return undefined;
  }
  let header: Partial<Jpeg2000Header> | undefined;
  let levels: number | undefined;
  // Marker segments up to the first tile part (SOT).
  for (let p = start + 2; p + 4 <= bytes.length && bytes[p] === 0xff && bytes[p + 1] !== 0x90; p += 2 + u16(p + 2)) {
    if (bytes[p + 1] === 0x51 && p + 43 <= bytes.length) {
      // SIZ: image and tile sizes, then the components.
      const ssiz = bytes[p + 40];
      header = {
        width: u32(p + 6) - u32(p + 14),
        height: u32(p + 10) - u32(p + 18),
        components: u16(p + 38),
        bits: (ssiz & 0x7f) + 1,
        signed: (ssiz & 0x80) !== 0,
      };
    } else if (bytes[p + 1] === 0x52 && p + 10 <= bytes.length) {
      // COD: coding style, whose parameters include the decomposition levels.
      levels = bytes[p + 9];
    }
  }
  return header && levels !== undefined ? ({ ...header, levels } as Jpeg2000Header) : undefined;
}

interface Jpeg2000Parameters {
  tileWidth: number;
  tileHeight: number;
  planarConfiguration: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  sampleFormat: number;
  photometric: number;
  compression: number;
}

export class Jpeg2000Decoder extends BaseDecoder {
  /** Tiles can be decoded at 1/2, 1/4 or 1/8 of their size, skipping resolution levels. */
  readonly scalable = true;

  async decodeBlock(buffer: ArrayBufferLike): Promise<ArrayBufferLike> {
    return this.decodeAt(buffer, 1);
  }

  /** Decodes at 1/`reduction` of the size (the tile width must be a multiple of it). */
  async decodeScaled(buffer: ArrayBufferLike, reduction: number): Promise<ArrayBufferLike> {
    return this.decodeAt(buffer, reduction);
  }

  private async decodeAt(buffer: ArrayBufferLike, reduction: number): Promise<ArrayBuffer> {
    const p = this.parameters as unknown as Jpeg2000Parameters;
    const planar = p.planarConfiguration === 2;
    const components = planar ? 1 : p.samplesPerPixel;
    const outBytes = p.bitsPerSample[0] / 8;
    const outWidth = p.tileWidth / reduction;
    const fullHeight = Math.ceil(p.tileHeight / reduction);
    const bytes = new Uint8Array(buffer);
    if (bytes.length === 0) {
      // Tiles that were never written (sparse files) read as zero.
      return new ArrayBuffer(outWidth * fullHeight * components * outBytes);
    }
    const header = readJpeg2000Header(bytes);
    if (!header) {
      throw new Error('JPEG 2000: the tile has no valid codestream header.');
    }
    if (header.components !== components) {
      throw new Error(`JPEG 2000: a tile has ${header.components} components, the image ${components} samples per pixel.`);
    }
    if (components !== 1 && components !== 3) {
      throw new Error(`JPEG 2000 with ${components} components is not supported.`);
    }
    if (outBytes !== 1 && outBytes !== 2) {
      throw new Error(`JPEG 2000 with ${p.bitsPerSample[0]} bits per sample is not supported.`);
    }
    if (header.width * header.height * components * 2 > MAX_DECODED_BYTES) {
      throw new Error(`JPEG 2000: a tile of ${header.width} × ${header.height} is too large.`);
    }
    const wanted = Math.round(Math.log2(reduction));
    const level = Math.min(wanted, header.levels);

    const { decoder, errors } = await openJpeg();
    errors.length = 0;
    try {
      decoder.getEncodedBuffer(bytes.length).set(bytes);
      if (level > 0) {
        decoder.decodeSubResolution(level, 0);
      } else {
        decoder.decode();
      }
    } catch (error) {
      // An exception thrown inside the WebAssembly can leave it in a bad state: start afresh next time.
      instance = undefined;
      throw new Error(`JPEG 2000: the decoder failed (${error instanceof Error ? error.message : String(error)}).`);
    }
    if (errors.length) {
      throw new Error(`JPEG 2000: ${errors[0]}`);
    }
    const decoded = decoder.getDecodedBuffer();
    const converted = decoder.getColorSpace() === OPJ_CLRSPC_SRGB;
    // Decoded at 1/2^level of the size; a remaining factor (fewer levels than asked) is sampled here.
    const step = 2 ** (wanted - level);
    let width = header.width;
    let height = header.height;
    for (let i = 0; i < level; i++) {
      width = Math.ceil(width / 2);
      height = Math.ceil(height / 2);
    }
    const inBytes = header.bits <= 8 ? 1 : 2;
    if (decoded.byteLength < width * height * components * inBytes) {
      throw new Error('JPEG 2000: the decoded tile is smaller than its header says.');
    }
    const source =
      inBytes === 1
        ? decoded
        : header.signed
          ? new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength >> 1)
          : new Uint16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength >> 1);
    const outHeight = Math.min(fullHeight, Math.ceil(height / step));
    const out = new ArrayBuffer(outWidth * outHeight * components * outBytes);
    const target =
      outBytes === 1 ? new Uint8ClampedArray(out) : p.sampleFormat === 2 ? new Int16Array(out) : new Uint16Array(out);
    const copyWidth = Math.min(outWidth, Math.ceil(width / step));
    for (let y = 0; y < outHeight; y++) {
      for (let x = 0; x < copyWidth; x++) {
        const s = (y * step * width + x * step) * components;
        const d = (y * outWidth + x) * components;
        for (let c = 0; c < components; c++) target[d + c] = source[s + c];
      }
    }
    if (components === 3 && !converted && (p.compression === APERIO_YCBCR || p.photometric === 6)) {
      ycbcrToRgb(target, (2 ** header.bits - 1) | 0);
    }
    return out;
  }
}

/** Converts interleaved YCbCr samples (full range, as JPEG/JFIF) to RGB in place. */
function ycbcrToRgb(data: Uint8ClampedArray | Int16Array | Uint16Array, max: number): void {
  const offset = (max + 1) / 2;
  const clamp = (v: number) => (v < 0 ? 0 : v > max ? max : Math.round(v));
  for (let i = 0; i + 2 < data.length; i += 3) {
    const y = data[i];
    const cb = data[i + 1] - offset;
    const cr = data[i + 2] - offset;
    data[i] = clamp(y + 1.402 * cr);
    data[i + 1] = clamp(y - 0.344136 * cb - 0.714136 * cr);
    data[i + 2] = clamp(y + 1.772 * cb);
  }
}
