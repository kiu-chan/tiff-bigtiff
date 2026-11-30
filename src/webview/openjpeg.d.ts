// OpenJPEG built for WebAssembly (decoder only), by Cornerstone: @cornerstonejs/codec-openjpeg.
declare module '@cornerstonejs/codec-openjpeg/decodewasmjs' {
  export interface FrameInfo {
    width: number;
    height: number;
    bitsPerSample: number;
    componentCount: number;
    isSigned: boolean;
  }

  /** Decodes one JPEG 2000 codestream or JP2 file at a time; reused for the next. */
  export interface J2KDecoder {
    /** A view of `length` bytes of WebAssembly memory to copy the encoded data into. */
    getEncodedBuffer(length: number): Uint8Array;
    /** A copy of the decoded samples: 8 or 16 bits, components interleaved. */
    getDecodedBuffer(): Uint8Array;
    decode(): void;
    /** Decodes at 1/2^level of the size, skipping the finest resolution levels. */
    decodeSubResolution(level: number, layer: number): void;
    getFrameInfo(): FrameInfo;
    getNumDecompositions(): number;
    /** OpenJPEG's colour space of the decoded data (1: sRGB, after converting YCbCr). */
    getColorSpace(): number;
    delete(): void;
  }

  export interface OpenJpegModule {
    J2KDecoder: new () => J2KDecoder;
  }

  const factory: (options?: {
    wasmBinary?: ArrayBuffer | Uint8Array;
    print?: (text: string) => void;
    printErr?: (text: string) => void;
  }) => Promise<OpenJpegModule>;
  export default factory;
}
