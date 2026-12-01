/**
 * JPEG XL tiles and strips (compression 50002, as GDAL and tifffile write them,
 * and 52546 of DNG 1.7). Grey and RGB samples of 8 bits are decoded by the
 * browser when it can (Chromium has decoded JPEG XL again since 2026), others
 * of up to 16 bits by libjxl built for WebAssembly, loaded the first time a
 * file needs it.
 */
import createJpegXLDecoder, { type JpegXLDecoder } from '@cornerstonejs/codec-libjxl/decodewasmjs';
import { BaseDecoder } from 'geotiff';
import { pixelsOf } from './jpeg';

/** The TIFF compressions of JPEG XL. */
export const JPEGXL_COMPRESSIONS = new Set([50002, 52546]);
/** Largest decoded block, in bytes (a corrupt header could ask for far more). */
const MAX_DECODED_BYTES = 512 * 1024 * 1024;

/** Why samples of this kind cannot be decoded from JPEG XL, if they cannot. */
export function describeUnsupportedJpegXl(format: number, bits: number, components: number): string | undefined {
  if (format === 3) return 'JPEG XL with floating point samples is not supported.';
  if (format === 2) return 'JPEG XL with signed integer samples is not supported.';
  if (bits !== 8 && bits !== 16) return `JPEG XL with ${bits} bits per sample is not supported.`;
  if (components !== 1 && components !== 3) {
    return `JPEG XL with ${components} samples per pixel is not supported (grey and RGB are).`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The browser's own decoder

/** A 1 × 1 grey JPEG XL image of value 128 (lossless). */
const PROBE = new Uint8Array([255, 10, 0, 16, 16, 20, 55, 2, 8, 4, 1, 0, 36, 0, 75, 24, 139, 21, 194, 73, 228, 0, 0]);

let native: Promise<boolean> | undefined;

/** Whether the browser decodes JPEG XL itself, as it should: tried once on a small image. */
export function canDecodeJpegXlNatively(): Promise<boolean> {
  native ??= (async () => {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return false;
    try {
      const bitmap = await createImageBitmap(new Blob([PROBE], { type: 'image/jxl' }), {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
      });
      const ok = bitmap.width === 1 && bitmap.height === 1 && pixelsOf(bitmap, 1, 1)[0] === 128;
      bitmap.close();
      return ok;
    } catch {
      return false;
    }
  })();
  return native;
}

// ---------------------------------------------------------------------------
// libjxl

let loadWasm: (() => Promise<ArrayBuffer>) | undefined;
let wasm: Promise<ArrayBuffer> | undefined;
let instance: Promise<JpegXLDecoder> | undefined;

/** Where libjxl's WebAssembly comes from: fetched in the webview, read from disk in tests. */
export function setJpegXlWasm(load: () => Promise<ArrayBuffer>): void {
  loadWasm = load;
  wasm = undefined;
  instance = undefined;
}

function libjxl(): Promise<JpegXLDecoder> {
  if (!instance) {
    const pending = (async () => {
      if (!loadWasm) {
        throw new Error('The JPEG XL decoder is not available.');
      }
      wasm ??= loadWasm();
      const wasmBinary = await wasm;
      const module = await createJpegXLDecoder({ wasmBinary: wasmBinary.slice(0), locateFile: (path) => path });
      return new module.JpegXLDecoder();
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

/** The message of an error thrown by the WebAssembly (C++ exceptions come as [type, message]). */
function errorText(error: unknown): string {
  if (Array.isArray(error)) return String(error[error.length - 1]);
  if (error instanceof Error) return error.message;
  return String(error);
}

// ---------------------------------------------------------------------------

interface JpegXlParameters {
  tileWidth: number;
  tileHeight: number;
  planarConfiguration: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  sampleFormat: number;
}

export class JpegXlDecoder extends BaseDecoder {
  async decodeBlock(buffer: ArrayBufferLike): Promise<ArrayBufferLike> {
    const p = this.parameters as unknown as JpegXlParameters;
    const components = p.planarConfiguration === 2 ? 1 : p.samplesPerPixel;
    const bits = p.bitsPerSample[0];
    const unsupported = describeUnsupportedJpegXl(p.sampleFormat, bits, components);
    if (unsupported) {
      throw new Error(unsupported);
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.length === 0) {
      // Tiles that were never written (sparse files) read as zero.
      return new ArrayBuffer(p.tileWidth * p.tileHeight * components * (bits / 8));
    }
    if (bits === 8 && (await canDecodeJpegXlNatively())) {
      return this.decodeNatively(bytes, components);
    }
    return this.decodeWithLibjxl(bytes, components, bits / 8);
  }

  private async decodeNatively(bytes: Uint8Array, components: number): Promise<ArrayBuffer> {
    const p = this.parameters as unknown as JpegXlParameters;
    const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/jxl' }), {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    const { width, height } = bitmap;
    const rgba = pixelsOf(bitmap, width, height);
    bitmap.close();
    const outHeight = Math.min(p.tileHeight, height);
    const out = new Uint8Array(p.tileWidth * outHeight * components);
    const copyWidth = Math.min(width, p.tileWidth);
    for (let y = 0; y < outHeight; y++) {
      for (let x = 0; x < copyWidth; x++) {
        const s = (y * width + x) * 4;
        const d = (y * p.tileWidth + x) * components;
        for (let c = 0; c < components; c++) out[d + c] = rgba[s + c];
      }
    }
    return out.buffer;
  }

  private async decodeWithLibjxl(bytes: Uint8Array, components: number, outBytes: number): Promise<ArrayBuffer> {
    const p = this.parameters as unknown as JpegXlParameters;
    const decoder = await libjxl();
    let decoded: Uint8Array;
    let width: number;
    let height: number;
    let inBytes: number;
    try {
      decoder.getEncodedBuffer(bytes.length).set(bytes);
      decoder.decode();
      const frame = decoder.getFrameInfo();
      ({ width, height } = frame);
      inBytes = frame.bitsPerSample <= 8 ? 1 : 2;
      if (frame.componentCount !== components) {
        throw new Error(`a tile has ${frame.componentCount} colour channels, the image ${components} samples per pixel`);
      }
      if (inBytes > outBytes) {
        throw new Error(`a tile has ${frame.bitsPerSample} bits per sample, the image ${outBytes * 8}`);
      }
      if (width * height * components * inBytes > MAX_DECODED_BYTES) {
        throw new Error(`a tile of ${width} × ${height} is too large`);
      }
      decoded = decoder.getDecodedBuffer();
      if (decoded.byteLength < width * height * components * inBytes) {
        throw new Error('the decoded tile is smaller than its header says');
      }
    } catch (error) {
      // An exception thrown inside the WebAssembly can leave it in a bad state: start afresh next time.
      instance = undefined;
      throw new Error(`JPEG XL: ${errorText(error)}.`);
    }
    // 16-bit samples are little-endian, as WebAssembly memory is.
    const source =
      inBytes === 1 ? decoded : new Uint16Array(decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + width * height * components * 2));
    const outHeight = Math.min(p.tileHeight, height);
    const out = new ArrayBuffer(p.tileWidth * outHeight * components * outBytes);
    const target = outBytes === 1 ? new Uint8Array(out) : new Uint16Array(out);
    const copyWidth = Math.min(width, p.tileWidth);
    for (let y = 0; y < outHeight; y++) {
      const s = y * width * components;
      const d = y * p.tileWidth * components;
      target.set(source.subarray(s, s + copyWidth * components), d);
    }
    return out;
  }
}
