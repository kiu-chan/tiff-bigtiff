// libjxl built for WebAssembly (decoder only), by Cornerstone: @cornerstonejs/codec-libjxl.
declare module '@cornerstonejs/codec-libjxl/decodewasmjs' {
  export interface FrameInfo {
    width: number;
    height: number;
    /** Bits per sample of the image, 1 to 16 (floating point is refused). */
    bitsPerSample: number;
    /** Colour channels: 1 (grey) or 3 (RGB). An alpha channel is not returned. */
    componentCount: number;
    isSigned: boolean;
  }

  /** Decodes one JPEG XL codestream or container at a time; reused for the next. */
  export interface JpegXLDecoder {
    /** A view of `length` bytes of WebAssembly memory to copy the encoded data into. */
    getEncodedBuffer(length: number): Uint8Array;
    /** A view of the decoded samples: 8 bits, or 16 bits little-endian, channels interleaved. */
    getDecodedBuffer(): Uint8Array;
    decode(): void;
    getFrameInfo(): FrameInfo;
    delete(): void;
  }

  export interface LibJxlModule {
    JpegXLDecoder: new () => JpegXLDecoder;
  }

  const factory: (options?: {
    wasmBinary?: ArrayBuffer | Uint8Array;
    /** Where the module would fetch its WebAssembly from; given so that it never works it out from import.meta. */
    locateFile?: (path: string) => string;
  }) => Promise<LibJxlModule>;
  export default factory;
}
