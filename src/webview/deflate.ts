/**
 * Deflate (compression 8, and the older 32946), inflated by the browser's own
 * zlib (DecompressionStream) when a block is large enough to repay the setting
 * up of a stream: several times faster than pako, the JavaScript inflater of
 * geotiff.js. pako still takes the small blocks, and any stream the browser
 * rejects (such as one followed by padding, which pako ignores).
 */
import { BaseDecoder } from 'geotiff';
// Not exported from the package entry point.
import GeotiffDeflateDecoder from '../../node_modules/geotiff/dist-module/compression/deflate.js';

/** Compressed blocks from this size are inflated natively. */
const NATIVE_MIN_BYTES = 16 * 1024;

export class DeflateDecoder extends BaseDecoder {
  private fallback: InstanceType<typeof GeotiffDeflateDecoder> | undefined;

  async decodeBlock(buffer: ArrayBufferLike): Promise<ArrayBufferLike> {
    if (buffer.byteLength >= NATIVE_MIN_BYTES && typeof DecompressionStream === 'function') {
      try {
        const stream = new Blob([buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('deflate'));
        return await new Response(stream).arrayBuffer();
      } catch {
        // Left to pako.
      }
    }
    this.fallback ??= new GeotiffDeflateDecoder(this.parameters as never);
    return this.fallback.decodeBlock(buffer as ArrayBuffer);
  }
}
