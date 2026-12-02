// Decoder tests: runs the worker's TIFF pipeline (src/webview/tiff.ts) under Node
// against the fixtures produced by test/make_fixtures.py.
//
//   python3 test/make_fixtures.py && npm test
//
// Set DUMP_PNG=1 to also write the rendered previews to test/out/ for inspection.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(root, 'test', 'fixtures');
const outDir = join(root, 'test', 'out');
if (!existsSync(fixtures)) {
  console.error('Missing test/fixtures. Run: python3 test/make_fixtures.py');
  process.exit(1);
}

const bundle = join(root, 'dist', 'test', 'tiff.mjs');
await esbuild.build({
  stdin: {
    contents: [
      `export * from './src/webview/tiff.ts';`,
      `export { MessageSource } from './src/webview/messageSource.ts';`,
      `export * from './src/shared/display.ts';`,
      `export * from './src/shared/geo.ts';`,
      `export * from './src/shared/projections.ts';`,
      `export { epsgProjected, latLonConversion } from './src/webview/crs.ts';`,
      `export * from './src/shared/colormaps.ts';`,
      `export * from './src/shared/xml.ts';`,
      `export { setJpeg2000Wasm, readJpeg2000Header, Jpeg2000Decoder } from './src/webview/jpeg2000.ts';`,
      `export { setJpegXlWasm, canDecodeJpegXlNatively, JpegXlDecoder } from './src/webview/jpegxl.ts';`,
      `export { crc32, crc64, decodeXz, LzmaDecoder } from './src/webview/lzma.ts';`,
      `export { isOmeXml, omeColor, readOme } from './src/webview/ome.ts';`,
      `export { imageJStack, lutColor, readImageJDescription, readImageJMetadata } from './src/webview/imagej.ts';`,
      `export { metresPer, planeOrder, secondsPer } from './src/webview/stack.ts';`,
      `export { isPhilips, jpegSize, readPhilips, tiffOfJpeg } from './src/webview/philips.ts';`,
      `export { isLeica, readLeica } from './src/webview/leica.ts';`,
      `export { DecodePool } from './src/webview/pool.ts';`,
    ].join('\n'),
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'error',
  // The OpenJPEG module (Emscripten) expects CommonJS globals in Node.js.
  banner: {
    js: [
      `import { createRequire as __createRequire } from 'node:module';`,
      `import { dirname as __dirnameOf } from 'node:path';`,
      `import { fileURLToPath as __pathOf } from 'node:url';`,
      `const require = __createRequire(import.meta.url);`,
      `const __filename = __pathOf(import.meta.url);`,
      `const __dirname = __dirnameOf(__filename);`,
    ].join('\n'),
  },
});
const lib = await import(pathToFileURL(bundle).href);
/** A decoder's WebAssembly, as the build copies it to dist/webview. */
const wasmFile = (name) => async () => {
  const wasm = readFileSync(join(root, 'dist', 'webview', name));
  return wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength);
};
lib.setJpeg2000Wasm(wasmFile('openjpeg.wasm'));
lib.setJpegXlWasm(wasmFile('libjxl.wasm'));

async function openFixture(name) {
  const handle = await open(join(fixtures, name), 'r');
  const size = (await handle.stat()).size;
  let reads = 0;
  let bytes = 0;
  const source = new lib.MessageSource(size, async (ranges) => {
    reads++;
    return Promise.all(
      ranges.map(async ({ offset, length }) => {
        bytes += length;
        const buf = new Uint8Array(length);
        const { bytesRead } = await handle.read(buf, 0, length, offset);
        return buf.buffer.slice(0, bytesRead);
      }),
    );
  });
  const tiff = await lib.openTiff(source);
  return { ...tiff, close: () => handle.close(), reads: () => reads, bytes: () => bytes };
}

/**
 * Renders `window` of a page as the viewer does: `display` chooses bands (or
 * channels), colour map, contrast and range, with the viewer's defaults.
 * Statistics come from the rendered region itself.
 */
async function render(page, window, outWidth, outHeight, tone, display = {}) {
  if (display.channels) {
    const channels = lib.validChannels(page.info, display.channels);
    const view = lib.viewOf(page, [], 'grey', channels);
    const { image, window: levelWindow } = lib.chooseLevel(page, window, outWidth);
    const region = await lib.readRegion(page, image, levelWindow, outWidth, outHeight, {}, view.samples);
    lib.addStats(page, view.samples, region.data);
    const first = view.samples.slice(0, 1);
    const mode = tone ?? (lib.isDataView(page.info, first) ? 'minmax' : 'full');
    const ranges = lib.channelRanges(page.info, channels, mode, view.samples.map((s) => page.sampleStats.get(s)));
    return { rgba: lib.toRGBA(view, region.data, outWidth * outHeight, ranges), image, width: outWidth, height: outHeight, ranges };
  }
  const bands = lib.validBands(page.info, display.bands ?? []);
  const view = lib.viewOf(page, bands, display.colormap ?? 'grey');
  const { image, window: levelWindow } = lib.chooseLevel(page, window, outWidth);
  const region = await lib.readRegion(page, image, levelWindow, outWidth, outHeight, {}, view.samples);
  const adjustable = lib.isAdjustable(page.info, bands);
  if (adjustable) lib.addStats(page, view.samples.slice(0, view.colors), region.data);
  const mode = tone ?? (lib.isDataView(page.info, bands) ? 'minmax' : 'full');
  const ranges = lib.viewRanges(page.info, bands, mode, display.range ?? null, (adjustable && lib.viewStats(page, view)) || []);
  return { rgba: lib.toRGBA(view, region.data, outWidth * outHeight, ranges), image, width: outWidth, height: outHeight, ranges };
}

function renderFull(page, tone, display) {
  return render(page, [0, 0, page.info.width, page.info.height], page.info.width, page.info.height, tone, display);
}

function loadNpy(name) {
  const buf = readFileSync(join(fixtures, name));
  const headerLen = buf.readUInt16LE(8);
  const header = buf.subarray(10, 10 + headerLen).toString('latin1');
  const shape = /'shape': \(([^)]*)\)/.exec(header)[1].split(',').filter(Boolean).map(Number);
  const descr = /'descr': '([^']+)'/.exec(header)[1];
  const bytes = buf.subarray(10 + headerLen);
  if (descr === '<f8') {
    // Copied, since the file's buffer need not be 8-byte aligned.
    return { shape, data: new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) };
  }
  assert.equal(descr, '|u1', `unsupported reference type ${descr}`);
  return { shape, data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

function pixel(result, x, y) {
  const o = (y * result.width + x) * 4;
  return Array.from(result.rgba.subarray(o, o + 4));
}

function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function writePng(file, { rgba, width, height }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const dump = process.env.DUMP_PNG === '1';
if (dump) mkdirSync(outDir, { recursive: true });

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    // Decoders can throw other things than errors (pako throws its message).
    console.log(`  ✗ ${name}\n    ${String(error?.stack ?? error).split('\n').slice(0, 3).join('\n    ')}`);
  }
}

/** `tolerance` is the max per-channel difference, or `{ mean }` for lossy data. */
function assertMatchesRgb(result, tolerance, name) {
  const refName = `${name.replace(/\.tif$/, '')}_reference.npy`;
  const rgbRef = loadNpy(existsSync(join(fixtures, refName)) ? refName : 'rgb8_reference.npy');
  const [h, w] = rgbRef.shape;
  assert.equal(result.width, w);
  assert.equal(result.height, h);
  let worst = 0;
  let sum = 0;
  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(result.rgba[i * 4 + c] - rgbRef.data[i * 3 + c]);
      worst = Math.max(worst, d);
      sum += d;
    }
    assert.equal(result.rgba[i * 4 + 3], 255);
  }
  if (typeof tolerance === 'number') {
    assert.ok(worst <= tolerance, `max channel difference ${worst} > ${tolerance}`);
  } else {
    const mean = sum / (w * h * 3);
    assert.ok(mean <= tolerance.mean, `mean channel difference ${mean.toFixed(2)} > ${tolerance.mean}`);
  }
}

async function withFixture(name, fn) {
  const tiff = await openFixture(name);
  try {
    const result = await fn(tiff);
    if (dump && result?.rgba) writePng(join(outDir, name.replace(/\.tif$/, '.png')), result);
  } finally {
    await tiff.close();
  }
}

console.log('RGB');
for (const [name, tolerance] of [
  ['rgb8_strips_none.tif', 0],
  ['rgb8_tiled_lzw_pred.tif', 0],
  ['rgb8_deflate_bigendian.tif', 0],
  ['rgb8_packbits.tif', 0],
  ['rgb8_planar_separate.tif', 0],
  ['rgb8_zstd.tif', 0],
  ['lzma_rgb.tif', 0],
  ['lzma_libtiff_rgb.tif', 0],
  // geotiff.js upsamples JPEG chroma with nearest neighbour, libjpeg interpolates.
  ['rgb8_jpeg_rgb.tif', { mean: 2 }],
  ['bigtiff_rgb8_tiled_jpeg.tif', { mean: 2 }],
  ['ycbcr_jpeg.tif', { mean: 2 }],
  ['cmyk8.tif', 2],
  // Pillow's own RGB -> Lab conversion is approximate.
  ['cielab8.tif', 20],
]) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      const result = await renderFull(tiff.pages[0]);
      assertMatchesRgb(result, tolerance, name);
      return result;
    }),
  );
}

await test('bigtiff flag', () =>
  withFixture('bigtiff_rgb8_tiled_jpeg.tif', async (tiff) => {
    assert.equal(tiff.info.bigTiff, true);
    assert.equal(tiff.info.pages[0].compression, 'JPEG');
  }),
);

await test('palette8.tif', () =>
  withFixture('palette8.tif', async (tiff) => {
    assert.equal(tiff.pages[0].kind, 'palette');
    const result = await renderFull(tiff.pages[0]);
    const [r, g, b] = pixel(result, 200, 150);
    assert.ok(r > 200 && g < 60 && b < 60, `expected red, got ${[r, g, b]}`);
    return result;
  }),
);

await test('rgba8_unassoc_alpha.tif', () =>
  withFixture('rgba8_unassoc_alpha.tif', async (tiff) => {
    assert.equal(tiff.info.pages[0].hasAlpha, true);
    const result = await renderFull(tiff.pages[0]);
    assert.equal(pixel(result, 0, 10)[3], 0);
    assert.equal(pixel(result, 399, 10)[3], 255);
    return result;
  }),
);

console.log('Gray / high bit depth');
await test('gray16_deflate.tif (min-max stretch)', () =>
  withFixture('gray16_deflate.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(lib.isAdjustable(page.info, []), true);
    assert.equal(lib.isDataView(page.info, []), true);
    const result = await renderFull(page, 'minmax');
    assert.deepEqual(pixel(result, 0, 0), [0, 0, 0, 255]);
    assert.deepEqual(pixel(result, 0, 299), [255, 255, 255, 255]);
    const full = await renderFull(page, 'full');
    assert.ok(pixel(full, 0, 299)[0] < 40, 'full range of a 16-bit image should be dark');
    return result;
  }),
);

await test('bigtiff_gray16_lzw.tif', () =>
  withFixture('bigtiff_gray16_lzw.tif', async (tiff) => {
    assert.equal(tiff.info.bigTiff, true);
    const result = await renderFull(tiff.pages[0]);
    assert.equal(pixel(result, 0, 0)[0], 0);
    assert.equal(pixel(result, 399, 0)[0], 255);
    return result;
  }),
);

await test('int16_signed.tif', () =>
  withFixture('int16_signed.tif', async (tiff) => {
    const result = await renderFull(tiff.pages[0]);
    assert.equal(pixel(result, 0, 0)[0], 0);
    assert.equal(pixel(result, 399, 0)[0], 255);
    const values = await lib.readPixel(tiff.pages[0], 0, 0);
    assert.deepEqual(values, [-20000]);
    return result;
  }),
);

for (const name of ['float32_nan_zstd_pred.tif', 'float64_gray.tif']) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      assert.equal(lib.fullRange(page.info, []), null);
      const result = await renderFull(page);
      assert.equal(pixel(result, 5, 5)[3], 0, 'NaN should be transparent');
      assert.equal(pixel(result, 200, 200)[3], 255);
      return result;
    }),
  );
}

console.log('Bilevel / CCITT');
const bilevelRef = loadNpy('bilevel_reference.npy');
for (const name of ['bilevel_none.tif', 'bilevel_packbits.tif', 'bilevel_rle.tif', 'bilevel_g3.tif', 'bilevel_g4.tif']) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      const result = await renderFull(page);
      const [h, w] = bilevelRef.shape;
      let mismatches = 0;
      for (let i = 0; i < w * h; i++) {
        const expected = bilevelRef.data[i] ? 255 : 0;
        if (result.rgba[i * 4] !== expected) mismatches++;
      }
      assert.equal(mismatches, 0, `${mismatches} pixels differ (${page.info.compression})`);
      // Downsampled preview averages to grey levels.
      const small = await render(page, [0, 0, w, h], 425, 550);
      assert.equal(small.width, 425);
      return result;
    }),
  );
}

console.log('Structure');
await test('multipage.tif', () =>
  withFixture('multipage.tif', async (tiff) => {
    assert.equal(tiff.pages.length, 3);
    assert.deepEqual(
      tiff.info.pages.map((p) => [p.width, p.height]),
      [[400, 300], [200, 150], [400, 300]],
    );
    const second = await renderFull(tiff.pages[1]);
    assert.equal(second.width, 200);
    return second;
  }),
);

await test('pyramid_bigtiff.tif uses overviews', () =>
  withFixture('pyramid_bigtiff.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(tiff.pages.length, 1);
    assert.deepEqual(
      page.info.levels.map((l) => l.width),
      [3200, 1600, 800, 400],
    );
    const readsBefore = tiff.reads();
    const preview = await render(page, [0, 0, 3200, 2400], 400, 300);
    assert.equal(preview.image.getWidth(), 400, 'preview should come from the smallest overview');
    assert.ok(tiff.reads() - readsBefore < 20, `too many reads: ${tiff.reads() - readsBefore}`);
    // Full-resolution detail window: red square of tile (1,1) at (1350..1450, 400..500)
    const detail = await render(page, [1300, 350, 1500, 550], 200, 200);
    assert.equal(detail.image.getWidth(), 3200);
    assert.deepEqual(pixel(detail, 100, 100), [255, 0, 0, 255]);
    return preview;
  }),
);

await test('nearest sampling for huge windows skips work', () =>
  withFixture('rgb8_tiled_lzw_pred.tif', async (tiff) => {
    const page = tiff.pages[0];
    const result = await render(page, [0, 0, 400, 300], 4, 3);
    assert.equal(result.width, 4);
    assert.equal(result.rgba.length, 4 * 3 * 4);
  }),
);

console.log('Sample layouts and byte order');
for (const name of [
  'gray12_le.tif',
  'gray12_be.tif',
  'uint24_le.tif',
  'int24_be.tif',
  'be_u16_pred2.tif',
  'be_u32_pred2.tif',
  'be_f32_pred3.tif',
  'uint64.tif',
  'int64_be.tif',
  'int64_pred2.tif',
  // LZW streams that fill the code table.
  'lzw_runs.tif',
  'float16_le.tif',
  'float16_be.tif',
  'int8.tif',
  'lerc_f32.tif',
  // LZMA as libtiff writes it (a Delta filter of 2 bytes), with a predictor, and in variants of .xz.
  'lzma_libtiff16.tif',
  'lzma_gray16_pred.tif',
  'lzma_variants.tif',
]) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      assert.equal(page.info.unsupported, undefined);
      const ref = loadNpy(name.replace(/\.tif$/, '_reference.npy'));
      const [h, w] = ref.shape;
      // Full-resolution values (wide integers are held as float32 for display).
      const region = await lib.readRegion(page, page.images[0], [0, 0, w, h], w, h);
      let wrong = 0;
      for (let i = 0; i < w * h; i++) {
        if (Math.fround(region.data[0][i]) !== Math.fround(ref.data[i])) wrong++;
      }
      assert.equal(wrong, 0, `${wrong} of ${w * h} values differ`);
      // The pixel readout gives exact values.
      for (const [x, y] of [[0, 0], [w - 1, 0], [w >> 1, h >> 1], [w - 1, h - 1]]) {
        assert.deepEqual(await lib.readPixel(page, x, y), [ref.data[y * w + x]], `readPixel(${x}, ${y})`);
      }
      return renderFull(page);
    }),
  );
}

console.log('NoData');
for (const name of ['nodata_f32_short.tif', 'nodata_f32_gdal.tif', 'nodata_u32_max.tif']) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      const result = await renderFull(page);
      assert.equal(pixel(result, 5, 5)[3], 0, 'NoData should be transparent');
      assert.equal(pixel(result, 40, 40)[3], 255);
      const { min, max } = page.sampleStats.get(0);
      assert.ok(min >= 0 && max < 6e6, `NoData must not count in the statistics (min ${min}, max ${max})`);
      const small = await render(page, [0, 0, 80, 64], 40, 32);
      assert.equal(pixel(small, 2, 2)[3], 0, 'NoData should be transparent when downsampled');
      return result;
    }),
  );
}

console.log('Pixel readout');
await test('readPixel reuses decoded strips', () =>
  withFixture('strip_cache.tif', async (tiff) => {
    const page = tiff.pages[0];
    const ref = loadNpy('strip_cache_reference.npy');
    await render(page, [0, 0, 256, 256], 256, 256);
    const readsBefore = tiff.reads();
    for (const [x, y] of [[3, 7], [1000, 900], [512, 511]]) {
      assert.deepEqual(await lib.readPixel(page, x, y), [ref.data[y * 1024 + x]]);
    }
    assert.equal(tiff.reads() - readsBefore, 0, 'readPixel should not read the strip again');
  }),
);

console.log('Large files');
await test('an uncompressed single strip is read in parts', () =>
  withFixture('uncompressed_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(page.info.layout, 'Strips of 1536 rows', 'the info panel shows the layout of the file');
    assert.ok(page.info.levels[0].tileHeight <= 16, `parts of ${page.info.levels[0].tileHeight} rows`);
    const before = tiff.bytes();
    const region = await lib.readRegion(page, page.images[0], [1000, 700, 1256, 956], 256, 256);
    const read = tiff.bytes() - before;
    assert.ok(read < 1.5 * 2 ** 20, `${read} bytes read for a 256 × 256 window of a 6 MB strip`);
    let wrong = 0;
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        if (region.data[0][y * 256 + x] !== ((1000 + x) * 31 + (700 + y) * 17) % 65536) wrong++;
      }
    }
    assert.equal(wrong, 0, `${wrong} values differ`);
    assert.deepEqual(await lib.readPixel(page, 2047, 1535), [(2047 * 31 + 1535 * 17) % 65536]);
  }),
);

const planeValues = (x, y) => [(x + y) % 256, (x * 3) % 256, (y * 5) % 256];
for (const name of ['uncompressed_planar.tif', 'uncompressed_strips.tif']) {
  await test(`${name} is read in parts`, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      assert.ok(page.info.levels[0].tileHeight < 100, `parts of ${page.info.levels[0].tileHeight} rows`);
      // Across the boundary between the file's strips of 500 rows, and at the edges.
      for (const [x, y] of [[0, 0], [17, 499], [18, 500], [19, 501], [1199, 999]]) {
        assert.deepEqual(await lib.readPixel(page, x, y), planeValues(x, y), `readPixel(${x}, ${y})`);
      }
      const region = await lib.readRegion(page, page.images[0], [300, 480, 340, 520], 40, 40);
      let wrong = 0;
      for (let y = 0; y < 40; y++) {
        for (let x = 0; x < 40; x++) {
          const want = planeValues(300 + x, 480 + y);
          for (let s = 0; s < 3; s++) if (region.data[s][y * 40 + x] !== want[s]) wrong++;
        }
      }
      assert.equal(wrong, 0, `${wrong} values differ`);
      return renderFull(page);
    }),
  );
}

await test('an uncompressed 1-bit strip is read in parts', () =>
  withFixture('uncompressed_1bit.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.ok(page.info.levels[0].tileHeight < 3000);
    for (const [x, y] of [[0, 0], [6, 4], [7, 5], [3999, 2999], [1234, 2345]]) {
      assert.deepEqual(await lib.readPixel(page, x, y), [(Math.floor(x / 7) + Math.floor(y / 5)) % 2], `readPixel(${x}, ${y})`);
    }
  }),
);

await test('a strip larger than the tile cache is decoded once', () =>
  withFixture('large_strip.tif', async (tiff) => {
    const page = tiff.pages[0];
    await render(page, [100, 100, 164, 164], 64, 64);
    const readsBefore = tiff.reads();
    const region = await lib.readRegion(page, page.images[0], [9000, 13000, 9064, 13064], 64, 64);
    assert.equal(tiff.reads() - readsBefore, 0, 'the strip should not be read and decoded again');
    assert.equal(region.data[0][65], (9001 + 2 * 13001) % 251);
  }),
);

await test('subifd_pyramid.tif uses the levels in its SubIFDs', () =>
  withFixture('subifd_pyramid.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(tiff.info.ifdCount, 1);
    assert.deepEqual(
      page.info.levels.map((l) => l.width),
      [4096, 2048, 1024, 512],
    );
    const readsBefore = tiff.reads();
    const preview = await render(page, [0, 0, 4096, 4096], 512, 512);
    assert.equal(preview.image.getWidth(), 512, 'preview should come from the smallest level');
    assert.ok(tiff.reads() - readsBefore < 20, `too many reads: ${tiff.reads() - readsBefore}`);
    assert.deepEqual(pixel(preview, 100, 50), [176, 176, 176, 255]);
    return preview;
  }),
);

/** Where the masks of the masked fixtures leave the image (make_fixtures.py, mask_valid). */
const maskValid = (x, y, width = 1024) => x + Math.floor(y / 2) < Math.floor(0.6 * width);

/**
 * The box filter of readRegion done the plain way: each output pixel the mean of
 * the pixels of `value` the mask leaves among those whose index maps to it; NaN if none.
 */
function maskedMeans([x0, y0, x1, y1], ow, oh, value, valid) {
  const sums = new Float64Array(ow * oh);
  const counts = new Uint32Array(ow * oh);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!valid(x, y)) continue;
      const o = Math.min(oh - 1, Math.floor(((y - y0) * oh) / (y1 - y0))) * ow + Math.min(ow - 1, Math.floor(((x - x0) * ow) / (x1 - x0)));
      sums[o] += value(x, y);
      counts[o]++;
    }
  }
  return Array.from(sums, (sum, o) => (counts[o] ? sum / counts[o] : NaN));
}

function assertSameValues(actual, expected, tolerance, what) {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) {
    const [a, e] = [actual[i], expected[i]];
    if (Number.isNaN(e) || Number.isNaN(a)) {
      assert.ok(Number.isNaN(e) && Number.isNaN(a), `${what}: pixel ${i} is ${a}, expected ${e}`);
    } else {
      assert.ok(Math.abs(a - e) <= tolerance, `${what}: pixel ${i} is ${a}, expected ${e}`);
    }
  }
}

for (const name of ['mask_gdal_gray.tif', 'mask_gdal_rgb.tif']) {
  await test(`${name}: masks are kept apart from the pages and their pyramid levels`, () =>
    withFixture(name, async (tiff) => {
      assert.equal(tiff.pages.length, 1, 'masks are not pages');
      const page = tiff.pages[0];
      assert.deepEqual(
        page.info.levels.map((l) => l.width),
        [1024, 512, 256],
      );
      assert.deepEqual(
        page.mask.map((image) => image.getWidth()),
        [1024, 512, 256],
      );
      // Zoomed out, the view comes from the image's smallest level, not from its mask, which
      // makes the pixels it masks transparent.
      const preview = await render(page, [0, 0, 1024, 1024], 256, 256, 'full');
      assert.equal(preview.image, page.images[2]);
      assert.equal(page.info.masked, true);
      assert.equal(page.info.hasAlpha, true);
      for (const [x, y] of [[10, 10], [100, 20], [200, 100], [255, 255]]) {
        const value = 100 + ((x * 4 + y * 4) % 50);
        const shown = maskValid(x * 4, y * 4) ? [value, value, value, 255] : [0, 0, 0, 0];
        assert.deepEqual(pixel(preview, x, y), shown, `pixel ${x}, ${y}`);
      }
      return preview;
    }),
  );
}

for (const [name, samples] of [['mask_gdal_gray.tif', [0]], ['mask_gdal_rgb.tif', [0, 1, 2]]]) {
  await test(`${name}: what the mask masks is left out of averages and statistics, and is transparent`, () =>
    withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      const value = (x, y) => 100 + ((x + y) % 50);
      // 10.24 pixels per output pixel: output pixels across the mask's edge average only what it leaves.
      for (const window of [[0, 0, 1024, 1024], [300, 200, 900, 700]]) {
        const { data } = await lib.readRegion(page, page.images[0], window, 100, 100, {}, samples);
        const expected = maskedMeans(window, 100, 100, value, maskValid);
        for (const band of data) assertSameValues(band, expected, 1e-3, `averaged ${window}`);
        lib.addStats(page, samples, data);
      }
      for (const sample of samples) {
        const stats = page.sampleStats.get(sample);
        assert.ok(stats.min >= 100 && stats.max <= 149, `statistics of the masked black left out: ${stats.min}..${stats.max}`);
      }
      // At full size, masked pixels are NaN in every sample.
      const window = [580, 0, 620, 40];
      const { data } = await lib.readRegion(page, page.images[0], window, 40, 40, {}, samples);
      const exact = maskedMeans(window, 40, 40, value, maskValid);
      for (const band of data) assertSameValues(band, exact, 0, 'full size');
      assert.equal(await lib.isMasked(page, 10, 10), false);
      assert.equal(await lib.isMasked(page, 1000, 10), true);
    }),
  );
}

await test('mask_strips.tif: strips masked by tiles of another size', () =>
  withFixture('mask_strips.tif', async (tiff) => {
    const page = tiff.pages[0];
    const valid = (x, y) => maskValid(x, y, 300);
    const value = (x, y) => 100 + ((x + y) % 50);
    const full = await lib.readRegion(page, page.images[0], [0, 0, 300, 200], 300, 200);
    assertSameValues(full.data[0], maskedMeans([0, 0, 300, 200], 300, 200, value, valid), 0, 'full size');
    const reduced = await lib.readRegion(page, page.images[0], [0, 0, 300, 200], 70, 45);
    assertSameValues(reduced.data[0], maskedMeans([0, 0, 300, 200], 70, 45, value, valid), 1e-3, 'averaged');
  }),
);

await test('mask_j2k.tif: tiles decoded at a reduced size are masked where their pixels are centred', () =>
  withFixture('mask_j2k.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(page.scalable, true);
    const { data } = await lib.readRegion(page, page.images[0], [0, 0, 1024, 1024], 256, 256);
    // Decoded at a quarter of their size: each output pixel is one decoded pixel, centred 2 pixels in.
    let masked = 0;
    for (let j = 0; j < 256; j++) {
      for (let i = 0; i < 256; i++) {
        const v = data[0][j * 256 + i];
        const [x, y] = [i * 4 + 2, j * 4 + 2];
        assert.equal(Number.isNaN(v), !maskValid(x, y), `pixel ${i}, ${j}`);
        if (Number.isNaN(v)) masked++;
        // Away from the mask's edge, the ramp (the wavelet's low band blurs across it).
        else if (maskValid(x + 16, y + 16)) assert.ok(Math.abs(v - (100 + Math.floor((x + y) / 32))) <= 2, `pixel ${i}, ${j}: ${v}`);
      }
    }
    assert.ok(masked > 40000, `${masked} masked`); // about 65% of the image
  }),
);

await test('mask_only.tif: a file of masks alone shows them', () =>
  withFixture('mask_only.tif', async (tiff) => {
    assert.equal(tiff.pages.length, 1);
    assert.equal(tiff.pages[0].info.photometric, 'Transparency mask');
    assert.equal(tiff.pages[0].mask, undefined);
  }),
);

await test('reduced_other_bits.tif: a reduced image of another bit depth is a page of its own', () =>
  withFixture('reduced_other_bits.tif', async (tiff) => {
    assert.deepEqual(
      tiff.pages.map((p) => [p.info.width, p.info.bitsPerSample[0], p.info.levels.length]),
      [[512, 16, 1], [256, 8, 1]],
    );
  }),
);

console.log('JPEG 2000');
for (const [name, tolerance] of [
  ['jpeg2000_rgb.tif', 0],
  ['jpeg2000_planar.tif', 0],
  ['aperio_33005.tif', 0],
  // YCbCr rounded to 8 bits, then converted back.
  ['aperio_33003.tif', 1],
]) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      assert.equal(tiff.pages[0].info.unsupported, undefined);
      const result = await renderFull(tiff.pages[0]);
      assertMatchesRgb(result, tolerance, 'rgb8.tif');
      return result;
    }),
  );
}

await test('jpeg2000_gray16.tif', () =>
  withFixture('jpeg2000_gray16.tif', async (tiff) => {
    const page = tiff.pages[0];
    const ref = loadNpy('jpeg2000_gray16_reference.npy');
    const [h, w] = ref.shape;
    const region = await lib.readRegion(page, page.images[0], [0, 0, w, h], w, h);
    let wrong = 0;
    for (let i = 0; i < w * h; i++) if (region.data[0][i] !== ref.data[i]) wrong++;
    assert.equal(wrong, 0, `${wrong} values differ`);
    assert.deepEqual(await lib.readPixel(page, 399, 299), [ref.data[299 * w + 399]]);
  }),
);

/** The first tile of a fixture, as stored. */
async function firstTile(tiff) {
  const fd = tiff.pages[0].images[0].getFileDirectory();
  const [offset, length] = (await Promise.all([fd.loadValueIndexed('TileOffsets', 0), fd.loadValueIndexed('TileByteCounts', 0)])).map(Number);
  const bytes = readFileSync(join(fixtures, tiff.name)).subarray(offset, offset + length);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

for (const [name, levels] of [
  ['jpeg2000_rgb.tif', 4],
  // Decoded at half size, then sampled.
  ['jpeg2000_one_level.tif', 1],
]) {
  await test(`${name}: tiles decode at a quarter of their size`, () =>
    withFixture(name, async (tiff) => {
      tiff.name = name;
      const tile = await firstTile(tiff);
      const header = lib.readJpeg2000Header(new Uint8Array(tile));
      assert.deepEqual(header, { width: 128, height: 128, components: 3, bits: 8, signed: false, levels });
      const decoder = new lib.Jpeg2000Decoder({
        tileWidth: 128,
        tileHeight: 128,
        planarConfiguration: 1,
        bitsPerSample: [8, 8, 8],
        samplesPerPixel: 3,
        sampleFormat: 1,
        photometric: 2,
        compression: 34712,
      });
      const quarter = new Uint8Array(await decoder.decodeScaled(tile, 4));
      assert.equal(quarter.length, 32 * 32 * 3);
      // Close to the average of each 4 × 4 block.
      const ref = loadNpy('rgb8_reference.npy');
      let sum = 0;
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
          for (let c = 0; c < 3; c++) {
            let mean = 0;
            for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) mean += ref.data[((y * 4 + dy) * 400 + x * 4 + dx) * 3 + c] / 16;
            sum += Math.abs(quarter[(y * 32 + x) * 3 + c] - mean);
          }
        }
      }
      const error = sum / (32 * 32 * 3);
      assert.ok(error < 3, `mean difference ${error.toFixed(2)} from the 4 × 4 averages`);
      // The decoder is still fine for full-size tiles.
      assert.deepEqual(Array.from(new Uint8Array(await decoder.decode(tile)).subarray(0, 3)), Array.from(ref.data.subarray(0, 3)));
    }),
  );
}

await test('a broken JPEG 2000 tile is reported, and the next one decodes', () =>
  withFixture('jpeg2000_rgb.tif', async (tiff) => {
    tiff.name = 'jpeg2000_rgb.tif';
    const tile = new Uint8Array(await firstTile(tiff));
    const decoder = new lib.Jpeg2000Decoder({
      tileWidth: 128,
      tileHeight: 128,
      planarConfiguration: 1,
      bitsPerSample: [8, 8, 8],
      samplesPerPixel: 3,
      sampleFormat: 1,
      photometric: 2,
      compression: 34712,
    });
    await assert.rejects(decoder.decode(tile.slice(0, 40).buffer), /JPEG 2000/);
    const broken = tile.slice();
    broken.fill(0x55, 200, 400);
    await decoder.decode(broken.buffer).catch(() => undefined); // damaged data: an error or noise
    assert.equal(new Uint8Array(await decoder.decode(tile.buffer))[0], 0);
  }),
);

console.log('JPEG XL');
await test('no JPEG XL decoder of the platform in Node: libjxl decodes', async () => {
  assert.equal(await lib.canDecodeJpegXlNatively(), false);
});

for (const [name, tolerance, compression] of [
  ['jpegxl_rgb.tif', 0, 'JPEG XL'],
  ['jpegxl_dng.tif', 0, 'JPEG XL (DNG)'],
  // Lossy: against libjxl's decoding in imagecodecs.
  ['jpegxl_rgb_lossy.tif', 1, 'JPEG XL'],
]) {
  await test(name, () =>
    withFixture(name, async (tiff) => {
      assert.equal(tiff.pages[0].info.unsupported, undefined);
      assert.equal(tiff.pages[0].info.compression, compression);
      const result = await renderFull(tiff.pages[0]);
      assertMatchesRgb(result, tolerance, name === 'jpegxl_rgb_lossy.tif' ? name : 'rgb8.tif');
      return result;
    }),
  );
}

/** Whether every value of the bands of a page is the reference's (bands interleaved in it). */
async function assertSameRegion(page, ref, bands) {
  const [h, w] = ref.shape;
  const region = await lib.readRegion(page, page.images[0], [0, 0, w, h], w, h);
  let wrong = 0;
  for (let b = 0; b < bands; b++) {
    for (let i = 0; i < w * h; i++) if (region.data[b][i] !== ref.data[i * bands + b]) wrong++;
  }
  assert.equal(wrong, 0, `${wrong} values differ`);
}

await test('jpegxl_gray16.tif: 16 bits, lossless', () =>
  withFixture('jpegxl_gray16.tif', async (tiff) => {
    const page = tiff.pages[0];
    const ref = loadNpy('jpegxl_gray16_reference.npy');
    await assertSameRegion(page, ref, 1);
    assert.deepEqual(await lib.readPixel(page, 399, 299), [ref.data[299 * 400 + 399]]);
  }),
);

await test('jpegxl_planar16.tif: planes of 16 bits in strips, the last one shorter', () =>
  withFixture('jpegxl_planar16.tif', async (tiff) => {
    await assertSameRegion(tiff.pages[0], loadNpy('jpegxl_planar16_reference.npy'), 3);
  }),
);

await test('jpegxl_gray8_strips.tif', () =>
  withFixture('jpegxl_gray8_strips.tif', async (tiff) => {
    const ref = loadNpy('rgb8_reference.npy');
    const red = { shape: ref.shape.slice(0, 2), data: ref.data.filter((_, i) => i % 3 === 0) };
    await assertSameRegion(tiff.pages[0], red, 1);
  }),
);

await test('JPEG XL that cannot be decoded is said so: floating point, alpha', async () => {
  await withFixture('jpegxl_float32.tif', async (tiff) => {
    assert.equal(tiff.pages[0].info.unsupported, 'JPEG XL with floating point samples is not supported.');
  });
  await withFixture('jpegxl_rgba.tif', async (tiff) => {
    assert.equal(tiff.pages[0].info.unsupported, 'JPEG XL with 4 samples per pixel is not supported (grey and RGB are).');
  });
});

await test('a broken JPEG XL tile is reported, and the next one decodes', () =>
  withFixture('jpegxl_rgb.tif', async (tiff) => {
    tiff.name = 'jpegxl_rgb.tif';
    const tile = new Uint8Array(await firstTile(tiff));
    const decoder = new lib.JpegXlDecoder({
      tileWidth: 128,
      tileHeight: 128,
      planarConfiguration: 1,
      bitsPerSample: [8, 8, 8],
      samplesPerPixel: 3,
      sampleFormat: 1,
    });
    await assert.rejects(decoder.decode(tile.slice(0, 40).buffer), /JPEG XL/);
    const broken = tile.slice();
    broken.fill(0x55, 100, 300);
    await decoder.decode(broken.buffer).catch(() => undefined); // damaged data: an error or noise
    assert.deepEqual(Array.from(new Uint8Array(await decoder.decode(tile.buffer)).slice(0, 3)), [0, 0, 0]);
  }),
);

console.log('LZMA');
await test('the checks of .xz: CRC-32 and CRC-64', () => {
  const digits = new TextEncoder().encode('123456789');
  assert.equal(lib.crc32(digits), 0xcbf43926);
  assert.deepEqual(lib.crc64(digits), [0xdf1939fa, 0x995dc9bb]);
});

await test('LZMA: damaged, cut short, refused and larger blocks', () =>
  withFixture('lzma_libtiff_rgb.tif', async (tiff) => {
    // The first strip, as libtiff wrote it: a Delta filter, then LZMA2, without a check.
    const fd = tiff.pages[0].images[0].getFileDirectory();
    const [offset, length] = (await Promise.all([fd.loadValueIndexed('StripOffsets', 0), fd.loadValueIndexed('StripByteCounts', 0)])).map(Number);
    const strip = new Uint8Array(readFileSync(join(fixtures, 'lzma_libtiff_rgb.tif')).subarray(offset, offset + length));
    const rows = Number(await fd.loadValue('RowsPerStrip'));
    const size = 400 * 3 * rows;
    const want = Buffer.from(loadNpy('rgb8_reference.npy').data.subarray(0, size));
    assert.ok(Buffer.from(lib.decodeXz(strip, size)).equals(want));
    // Room for less: what fits, as libtiff decodes it. Room for more: what there is.
    assert.ok(Buffer.from(lib.decodeXz(strip, 1000)).equals(want.subarray(0, 1000)));
    assert.equal(lib.decodeXz(strip, size + 100).length, size);

    const decoder = new lib.LzmaDecoder({ tileWidth: 400, tileHeight: rows, planarConfiguration: 1, bitsPerSample: [8, 8, 8], predictor: 1 });
    await assert.rejects(decoder.decode(strip.slice(1).buffer), /^Error: LZMA: a block is not an \.xz stream\.$/);
    await assert.rejects(decoder.decode(strip.slice(0, strip.length >> 1).buffer), /^Error: LZMA: the data ends early\.$/);
    const damaged = strip.slice();
    damaged[strip.length >> 1] ^= 0x10;
    await assert.rejects(decoder.decode(damaged.buffer), /^Error: LZMA: the data is damaged\.$/);
    // A filter for executable code (x86 BCJ) in place of Delta, its header's CRC-32 made right.
    const refused = strip.slice();
    const headerEnd = 12 + (refused[12] + 1) * 4 - 4;
    assert.equal(refused[14], 0x03);
    refused[14] = 0x04;
    new DataView(refused.buffer).setUint32(headerEnd, lib.crc32(refused, 12, headerEnd), true);
    await assert.rejects(decoder.decode(refused.buffer), /^Error: LZMA: filter 0x4 is not supported \(only Delta and LZMA2 are\)\.$/);
    // The decoder is not left broken.
    assert.ok(Buffer.from(new Uint8Array(await decoder.decode(strip.buffer))).equals(want));
  }),
);

await test('LZMA: a block that fails its check is reported', () =>
  withFixture('lzma_variants.tif', async (tiff) => {
    const fd = tiff.pages[0].images[0].getFileDirectory();
    const file = readFileSync(join(fixtures, 'lzma_variants.tif'));
    for (const [strip, check] of [[1, 'CRC-32'], [5, 'CRC-64']]) {
      const [offset, length] = (await Promise.all([fd.loadValueIndexed('StripOffsets', strip), fd.loadValueIndexed('StripByteCounts', strip)])).map(Number);
      const stream = new Uint8Array(file.subarray(offset, offset + length));
      // The check comes last before the index, whose size the footer gives.
      const indexSize = (new DataView(stream.buffer).getUint32(length - 8, true) + 1) * 4;
      stream[length - 12 - indexSize - 1] ^= 1;
      assert.throws(() => lib.decodeXz(stream, 400 * 50), new RegExp(`^Error: LZMA: a block fails its check \\(${check}\\)\\.$`));
    }
  }),
);

await test('aperio_slide.svs: the pyramid, and the thumbnail, label and macro as pages', () =>
  withFixture('aperio_slide.svs', async (tiff) => {
    assert.deepEqual(
      tiff.info.pages.map((p) => [p.name, p.width, p.height]),
      [
        [undefined, 2048, 1536],
        ['Thumbnail', 512, 384],
        ['Label', 300, 200],
        ['Macro', 600, 200],
      ],
    );
    const page = tiff.pages[0];
    assert.equal(page.info.compression, 'JPEG 2000 (Aperio RGB)');
    assert.deepEqual(
      page.info.levels.map((l) => l.width),
      [2048, 512],
    );
    const slide = (x, y) => [((Math.floor(x / 64) + Math.floor(y / 64)) % 2) * 200 + 20, Math.floor(x / 8), Math.floor(y / 6), 255];
    const readsBefore = tiff.reads();
    const preview = await render(page, [0, 0, 2048, 1536], 512, 384);
    assert.equal(preview.image.getWidth(), 512, 'the preview comes from the reduced level');
    assert.ok(tiff.reads() - readsBefore < 10, `too many reads: ${tiff.reads() - readsBefore}`);
    assert.deepEqual(pixel(preview, 100, 50), slide(400, 200));
    const detail = await render(page, [1000, 700, 1064, 764], 64, 64);
    assert.deepEqual(pixel(detail, 10, 10), slide(1010, 710));
    // Half size: the baseline's tiles, decoded at half size.
    const half = await render(page, [0, 0, 2048, 1536], 1024, 768);
    assert.equal(half.image.getWidth(), 2048);
    const got = pixel(half, 100, 50);
    slide(200, 100).forEach((v, c) => assert.ok(Math.abs(got[c] - v) <= 2, `half size: ${got} vs ${slide(200, 100)}`));
    return preview;
  }),
);

console.log('OME-TIFF');
await test('ome_czt.ome.tif: each plane of a series is a page, with its channels', () =>
  withFixture('ome_czt.ome.tif', async (tiff) => {
    const ome = tiff.info.stack;
    assert.equal(ome.format, 'OME-TIFF');
    assert.deepEqual(
      ome.series.map((s) => [s.name, s.firstPage, s.sizeX, s.sizeY, s.sizeC, s.sizeZ, s.sizeT, s.dimensionOrder]),
      [
        ['Cells', 0, 48, 40, 3, 4, 2, 'XYZCT'],
        ['Overview', 8, 40, 30, 1, 1, 1, 'XYCZT'],
      ],
    );
    assert.deepEqual(ome.series[0].channels, ['DAPI', 'GFP', 'RFP']);
    assert.equal(ome.series[0].zStep, 2 * 1e-6);
    assert.equal(ome.note, undefined);
    assert.equal(tiff.pages.length, 9);
    for (const [t, z] of [[0, 0], [1, 2]]) {
      const page = tiff.pages[t * 4 + z];
      const v = (c, x, y) => 10000 * t + 1000 * z + 100 * c + ((x + 2 * y) % 100);
      assert.deepEqual(page.info.plane, { series: 0, z, t });
      assert.equal(page.info.name, 'Cells');
      assert.equal(page.info.samplesPerPixel, 3);
      assert.deepEqual(page.info.sampleLabels, ['DAPI', 'GFP', 'RFP']);
      // Colours: 65535 (0x0000FFFF) is blue, 16711935 green, -16776961 (0xFF0000FF) red.
      assert.deepEqual(page.info.bands, [
        { name: 'DAPI', color: [0, 0, 255] },
        { name: 'GFP', color: [0, 255, 0] },
        { name: 'RFP', color: [255, 0, 0] },
      ]);
      assert.equal(page.info.preferChannels, true);
      assert.deepEqual(page.info.pixelSize, { x: 0.5 * 1e-6, y: 0.5 * 1e-6 });
      assert.equal(page.info.levels.length, 2, 'the SubIFD level of every channel');
      assert.deepEqual(await lib.readPixel(page, 30, 17), [0, 1, 2].map((c) => v(c, 30, 17)));
      // Samples of any channels, in any order, at full size and from each channel's reduced level.
      const full = await lib.readRegion(page, page.images[0], [0, 0, 48, 40], 48, 40, {}, [2, 0]);
      assert.equal(full.data[0][17 * 48 + 30], v(2, 30, 17));
      assert.equal(full.data[1][17 * 48 + 30], v(0, 30, 17));
      const reduced = await lib.readRegion(page, page.images[1], [0, 0, 24, 20], 24, 20, {}, [1]);
      assert.equal(reduced.data[0][5 * 24 + 7], v(1, 14, 10));
    }
    // Progress and partial rows of the channels' reads, together.
    const page = tiff.pages[5];
    let last = [0, 0];
    const rows = [];
    const region = await lib.readRegion(page, page.images[0], [0, 0, 48, 40], 24, 20, {
      onProgress: (done, total) => (last = [done, total]),
      onRows: (count, snapshot) => rows.push([count, snapshot().length]),
    });
    assert.equal(region.data.length, 3);
    assert.ok(last[0] === last[1] && last[1] > 0, `progress ${last}`);
    assert.ok(rows.every(([, samples]) => samples === 3), JSON.stringify(rows));
    // The OME-XML is the description of each plane's page.
    assert.ok(page.info.texts.some((text) => text.root === 'OME'));
    assert.match(await lib.readTextTag(page.textImage, 270), /^<\?xml/);
    // The RGB series.
    const overview = tiff.pages[8];
    assert.deepEqual(overview.info.plane, { series: 1, z: 0, t: 0 });
    assert.equal(overview.info.colorModel, 'rgb');
    assert.equal(overview.info.name, 'Overview');
  }),
);

await test('ome_order.ome.tif: planes placed by TiffData, in another dimension order', () =>
  withFixture('ome_order.ome.tif', async (tiff) => {
    const [series] = tiff.info.stack.series;
    assert.deepEqual([series.dimensionOrder, series.sizeC, series.sizeZ, series.sizeT, series.acquired], ['XYCTZ', 2, 3, 1, '2026-11-30T09:15:00']);
    assert.equal(tiff.pages.length, 3);
    for (let z = 0; z < 3; z++) {
      const page = tiff.pages[z];
      assert.deepEqual(page.info.plane, { series: 0, z, t: 0 });
      assert.deepEqual(await lib.readPixel(page, 5, 3), [1000 * z + 8, 1000 * z + 108]);
      // No colours given: the viewer's; a pixel of 250 nm, the same across.
      assert.deepEqual(page.info.bands, [{ name: 'A' }, { name: 'B' }]);
      assert.deepEqual(page.info.pixelSize, { x: 250 * 1e-9, y: 250 * 1e-9 });
    }
  }),
);

await test('ome_multifile.ome.tif: planes in another file are not read; the pages of this one are shown', () =>
  withFixture('ome_multifile.ome.tif', async (tiff) => {
    assert.deepEqual(tiff.info.stack.series, []);
    assert.match(tiff.info.stack.note, /other files/);
    assert.equal(tiff.pages.length, 1);
    assert.equal(tiff.pages[0].info.plane, undefined);
    assert.deepEqual(await lib.readPixel(tiff.pages[0], 3, 3), [7]);
  }),
);

await test('OME-XML: colours, units, and what is not OME', () => {
  assert.deepEqual(lib.omeColor('-1'), [255, 255, 255]);
  assert.deepEqual(lib.omeColor('255'), [0, 0, 0]);
  assert.equal(lib.omeColor('red'), undefined);
  assert.equal(lib.isOmeXml('<?xml version="1.0"?>\n<OME xmlns="x"><Image/></OME>'), true);
  assert.equal(lib.isOmeXml('<ome:OME xmlns:ome="x"/>'), true);
  assert.equal(lib.isOmeXml('ImageJ=1.54f'), false);
  assert.equal(lib.isOmeXml('<GDALMetadata/>'), false);
  const xml = (attributes, inner = '') =>
    `<OME><Image Name="x"><Pixels DimensionOrder="XYZCT" Type="uint8" SizeX="4" SizeY="4" SizeC="1" SizeZ="2" SizeT="1" ${attributes}>${inner}</Pixels></Image></OME>`;
  // Micrometres by default; Y as X where not given; a pixel unit has no physical size.
  assert.deepEqual(lib.readOme(xml('PhysicalSizeX="2" PhysicalSizeY="3"')).images[0].physical, { x: 2e-6, y: 3e-6, z: undefined });
  assert.deepEqual(lib.readOme(xml('PhysicalSizeX="1" PhysicalSizeXUnit="mm"')).images[0].physical.x, 1e-3);
  assert.equal(lib.readOme(xml('PhysicalSizeX="1" PhysicalSizeXUnit="pixel"')).images[0].physical.x, undefined);
  // Without TiffData, planes are the IFDs in order; one TiffData without IFD or PlaneCount covers them all.
  assert.deepEqual(lib.readOme(xml('')).images[0].ifds, [0, 1]);
  assert.deepEqual(lib.readOme(xml('', '<TiffData/>')).images[0].ifds, [0, 1]);
  assert.deepEqual(lib.readOme(xml('', '<TiffData IFD="5"/>')).images[0].ifds, [5, -1]);
  // An RGB channel counts once.
  const rgb = lib.readOme('<OME><Image><Pixels DimensionOrder="XYCZT" SizeX="4" SizeY="4" SizeC="3" SizeZ="1" SizeT="1"><Channel SamplesPerPixel="3"/></Pixels></Image></OME>');
  assert.equal(rgb.images[0].sizeC, 1);
  assert.equal(lib.readOme('<GDALMetadata/>'), undefined);
});

console.log('ImageJ');
await test('imagej_hyperstack.tif: frames and slices as pages, channels in their LUTs and display ranges', () =>
  withFixture('imagej_hyperstack.tif', async (tiff) => {
    const { stack } = tiff.info;
    assert.equal(stack.format, 'ImageJ');
    assert.deepEqual(
      stack.series.map((s) => [s.name, s.firstPage, s.sizeX, s.sizeY, s.sizeC, s.sizeZ, s.sizeT, s.dimensionOrder, s.pixelType]),
      [['', 0, 32, 24, 3, 4, 2, 'XYCZT', undefined]],
    );
    assert.equal(stack.series[0].zStep, 1.5e-6);
    assert.equal(stack.series[0].timeStep, 0.25);
    assert.deepEqual(stack.series[0].channels, ['', '', '']);
    assert.deepEqual(stack.items, [['Mode', 'composite'], ['Objective', '63x'], ['Operator', 'Test']]);
    assert.equal(stack.note, undefined);
    assert.equal(tiff.pages.length, 8);
    for (const [t, z] of [[0, 0], [1, 2]]) {
      const page = tiff.pages[t * 4 + z];
      const v = (c, x, y) => 10000 * t + 1000 * z + 100 * c + ((x + 2 * y) % 100);
      assert.deepEqual(page.info.plane, { series: 0, z, t });
      assert.equal(page.info.name, undefined);
      assert.equal(page.info.samplesPerPixel, 3);
      assert.deepEqual(page.info.sampleLabels, ['C1', 'C2', 'C3']);
      assert.deepEqual(page.info.bands, [
        { color: [0, 0, 255], range: [0, 4000] },
        { color: [0, 255, 0], range: [100, 5000] },
        { color: [255, 0, 255], range: [200, 6000] },
      ]);
      assert.equal(page.info.preferChannels, true);
      assert.deepEqual(page.info.pixelSize, { x: 0.5e-6, y: 0.5e-6 });
      assert.equal(page.info.planeLabel, [0, 1, 2].map((c) => `c${c} z${z} t${t}`).join('\n'));
      assert.deepEqual(await lib.readPixel(page, 30, 17), [0, 1, 2].map((c) => v(c, 30, 17)));
    }
    // IJMetadata's Info, as a text of every page (big-endian UTF-16 here).
    const page = tiff.pages[5];
    const info = page.info.texts.find((text) => text.tag === 50839);
    assert.equal(info.label, 'ImageJ info');
    assert.equal(info.preview, 'Written for the tests\nExposure = 10 ms');
    assert.equal(await lib.readTextTag(page.textImage, 50839), 'Written for the tests\nExposure = 10 ms');
  }),
);

await test('imagej_gray.tif: channels shown one at a time (grayscale mode), slices as pages', () =>
  withFixture('imagej_gray.tif', async (tiff) => {
    const [series] = tiff.info.stack.series;
    assert.deepEqual([series.sizeC, series.sizeZ, series.sizeT, series.zStep], [2, 3, 1, undefined]);
    assert.deepEqual(tiff.info.stack.items, [['Mode', 'grayscale']]);
    assert.equal(tiff.pages.length, 3);
    for (let z = 0; z < 3; z++) {
      const page = tiff.pages[z];
      assert.equal(page.info.preferChannels, undefined);
      assert.equal(page.info.pixelSize, undefined);
      assert.deepEqual(page.info.bands, [{}, {}]);
      assert.deepEqual(await lib.readPixel(page, 5, 3), [50 * z + 8, 50 * z + 18]);
    }
  }),
);

await test('imagej_signed16.tif: values calibrated by a straight line, and a pixel size in an escaped unit', () =>
  withFixture('imagej_signed16.tif', async (tiff) => {
    assert.equal(tiff.pages.length, 1);
    const [page] = tiff.pages;
    assert.deepEqual(page.info.plane, { series: 0, z: 0, t: 0 });
    // "Gray Value" is no unit.
    assert.deepEqual(page.info.bands, [{ scale: 1, offset: -32768 }]);
    assert.deepEqual(page.info.pixelSize, { x: 0.25e-6, y: 0.25e-6 });
    assert.deepEqual(await lib.readPixel(page, 7, 5), [7 * 100 - 5 * 300 + 32768]);
  }),
);

await test('imagej_virtual.tif: a stack whose first image only has an IFD, the others after it', () =>
  withFixture('imagej_virtual.tif', async (tiff) => {
    const { stack } = tiff.info;
    assert.match(stack.note, /Only the first image has an IFD/);
    assert.deepEqual([stack.series[0].sizeZ, stack.series[0].zStep], [5, 200 * 1e-9]);
    assert.equal(tiff.pages.length, 5);
    for (let z = 0; z < 5; z++) {
      const page = tiff.pages[z];
      assert.deepEqual(page.info.plane, { series: 0, z, t: 0 });
      assert.deepEqual(await lib.readPixel(page, 5, 3), [1000 * z + 11]);
      const region = await lib.readRegion(page, page.images[0], [0, 0, 32, 24], 32, 24);
      assert.equal(region.data[0][23 * 32 + 31], 1000 * z + ((31 + 46) % 100));
    }
  }),
);

await test('imagej_samples.tif: channels that are the samples of one image, in their LUTs', () =>
  withFixture('imagej_samples.tif', async (tiff) => {
    assert.equal(tiff.pages.length, 1);
    const [page] = tiff.pages;
    assert.deepEqual(tiff.info.stack.series.map((s) => [s.sizeC, s.sizeZ, s.sizeT]), [[3, 1, 1]]);
    assert.equal(page.info.preferChannels, true);
    assert.deepEqual(page.info.sampleLabels, ['C1', 'C2', 'C3']);
    assert.deepEqual(
      page.info.bands,
      [0, 1, 2].map((c) => ({ color: [0, 1, 2].map((k) => (k === c ? 255 : 0)), range: [100 * c, 100 * c + 50] })),
    );
    assert.deepEqual(await lib.readPixel(page, 4, 2), [6, 106, 206]);
  }),
);

await test('ImageJ descriptions: escapes, plain stacks, orders, RGB, calibrations, LUTs, units', () => {
  const description = (text) => lib.readImageJDescription(`ImageJ=1.54f\n${text}`);
  assert.equal(description('unit=\\u00B5m\nvunit=a\\u005cb').get('unit'), 'µm');
  assert.equal(description('vunit=a\\u005cb').get('vunit'), 'a\\b');
  assert.equal(lib.readImageJDescription('<OME/>'), undefined);
  assert.ok(lib.readImageJDescription('SCIFIO=0.46.0\nimages=2'));
  const gray = { samplesPerPixel: 1, rgb: false, width: 4, height: 3, resolution: {} };
  const stack = (text, plane = gray, extras = {}) => lib.imageJStack(description(text), extras, plane);
  // An older plain stack gives its images only: they are slices.
  assert.deepEqual([stack('images=5').sizeZ, stack('images=5').ifds], [5, [0, 1, 2, 3, 4]]);
  // Another order: the planes of c + C × (z + Z × t) are at their place in the file.
  assert.deepEqual(stack('images=6\nchannels=2\nslices=3\norder=zct').ifds, [0, 3, 1, 4, 2, 5]);
  assert.equal(stack('images=6\nchannels=2\nslices=3\norder=zzt').dimensionOrder, 'XYCZT');
  assert.equal(stack('channels=0'), undefined);
  // An RGB picture's samples are its colours, not channels.
  const rgb = stack('images=2\nchannels=3\nslices=2', { ...gray, samplesPerPixel: 3, rgb: true });
  assert.deepEqual([rgb.sizeC, rgb.sizeZ, rgb.bands, rgb.channelNames.length, rgb.showChannels], [1, 2, [], 1, false]);
  // Calibrations: a straight line, other functions (not worked out, nor their unit), a unit alone (floating point).
  assert.deepEqual(stack('cf=0\nc0=-10\nc1=0.5\nvunit=mV').bands, [{ scale: 0.5, offset: -10, unit: 'mV' }]);
  assert.deepEqual(stack('cf=0\nc0=0\nc1=1\nvunit=mV').bands, [{ unit: 'mV' }]);
  assert.deepEqual(stack('cf=1\nc0=1\nc1=2\nc2=3\nvunit=OD').bands, [{}]);
  assert.deepEqual(stack('vunit=nm').bands, [{}].map(() => ({ unit: 'nm' })));
  // Lengths and times in ImageJ's units; a pixel, or an unknown unit, gives none.
  const plane = { ...gray, resolution: { x: 4, y: 2 } };
  assert.deepEqual(stack('unit=inch', plane).physical, { x: 0.0254 / 4, y: 0.0254 / 2, z: undefined });
  assert.deepEqual(stack('images=3\nslices=3\nunit=um\nzunit=mm', plane).physical.z, 1e-3);
  assert.equal(stack('unit=pixel', plane).physical.x, undefined);
  assert.equal(stack('images=4\nframes=4\nfinterval=2\ntunit=min').timeStep, 120);
  assert.equal(stack('images=4\nframes=4\nfinterval=2\ntunit=fortnight').timeStep, undefined);
  // The colour of a LUT: where it ends, unless it gets darker.
  const lut = (r, g, b) => Uint8Array.from([...r, ...g, ...b]);
  const up = Array.from({ length: 256 }, (_, i) => i);
  const flat = new Array(256).fill(0);
  assert.deepEqual(lib.lutColor(lut(up, up, flat)), [255, 255, 0]);
  assert.equal(lib.lutColor(lut([...up].reverse(), flat, flat)), undefined);
  assert.deepEqual([lib.metresPer('micron'), lib.metresPer('Mm'), lib.metresPer('MM'), lib.metresPer('pixel')], [1e-6, 1e6, 1e-3, undefined]);
  assert.deepEqual([lib.secondsPer('sec'), lib.secondsPer('msec'), lib.secondsPer('hr')], [1, 1e-3, 3600]);
});

await test('IJMetadata: either byte order, and parts that do not fit are left out', () => {
  for (const littleEndian of [true, false]) {
    const utf16 = (text) => {
      const bytes = new Uint8Array(text.length * 2);
      const view = new DataView(bytes.buffer);
      [...text].forEach((ch, i) => view.setUint16(2 * i, ch.charCodeAt(0), littleEndian));
      return bytes;
    };
    const type = (code) => (littleEndian ? [...code].reverse().join('') : code);
    const header = new Uint8Array(4 + 8 * 3);
    const view = new DataView(header.buffer);
    header.set([...(littleEndian ? 'JIJI' : 'IJIJ')].map((c) => c.charCodeAt(0)));
    [['info', 1], ['rang', 1], ['labl', 2]].forEach(([code, count], i) => {
      header.set([...type(code)].map((c) => c.charCodeAt(0)), 4 + 8 * i);
      view.setUint32(8 + 8 * i, count, littleEndian);
    });
    const range = new Uint8Array(16);
    new DataView(range.buffer).setFloat64(0, -1.5, littleEndian);
    new DataView(range.buffer).setFloat64(8, 2.5, littleEndian);
    const parts = [header, utf16('Ünïcode'), range, utf16('one'), utf16('two')];
    const data = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    parts.reduce((at, part) => (data.set(part, at), at + part.length), 0);
    const counts = parts.map((part) => part.length);
    assert.deepEqual(lib.readImageJMetadata(data, counts, littleEndian), { info: 'Ünïcode', ranges: [-1.5, 2.5], labels: ['one', 'two'] });
    // Cut short: the parts read so far.
    assert.deepEqual(lib.readImageJMetadata(data.subarray(0, data.length - 2), counts, littleEndian), { info: 'Ünïcode', ranges: [-1.5, 2.5] });
    assert.deepEqual(lib.readImageJMetadata(data.subarray(0, 8), counts, littleEndian), {});
  }
});

console.log('Philips TIFF');
await test('philips.tiff: levels scaled by their pixel spacings, tiles not written white, the label and macro as pages', () =>
  withFixture('philips.tiff', async (tiff) => {
    assert.deepEqual(
      tiff.pages.map((p) => [p.info.name, p.info.width, p.info.height, p.images.length]),
      [
        [undefined, 1024, 768, 3],
        ['Macro', 200, 100, 1],
        ['Label', 120, 80, 1],
      ],
    );
    const [page, macro, label] = tiff.pages;
    assert.deepEqual(page.downsamples, [1, 2, 4]);
    assert.deepEqual(page.info.levels.map((l) => [l.width, l.height, l.downsample]), [[1024, 768, 1], [512, 512, 2], [256, 256, 4]]);
    assert.deepEqual(page.info.pixelSize, { x: 0.25e-6, y: 0.25e-6 });
    assert.deepEqual(tiff.info.slide, {
      format: 'Philips TIFF',
      items: [['Barcode', 'TEST-1'], ['Acquired', '2026-01-02 03:04:05'], ['Scanner', 'PHILIPS'], ['Software versions', '1.0, 2.0']],
    });
    const near = (actual, expected, what) => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) <= 12), `${what}: ${actual} ≠ ${expected}`);
    const [red, green, blue, yellow] = [[200, 30, 30], [30, 200, 30], [30, 30, 200], [220, 220, 30]];
    const points = [[[250, 175], red], [[700, 175], green], [[250, 525], blue], [[750, 525], yellow]];
    // The colour shown at a pixel of a page, read at full size.
    const colour = async (p, x, y) => Array.from((await render(p, [x, y, x + 1, y + 1], 1, 1)).rgba.slice(0, 3));
    for (const [[x, y], expected] of points) near(await colour(page, x, y), expected, `full size at ${x}, ${y}`);
    // Each level where its pixel spacing puts it (their sizes would put level 2's quadrants a third lower).
    for (const [level, out] of [[1, 512], [2, 256]]) {
      const { image, window } = lib.chooseLevel(page, [0, 0, 1024, 768], out);
      assert.equal(image, page.images[level]);
      assert.deepEqual(window, [0, 0, 1024 / 2 ** level, 768 / 2 ** level]);
      const shown = await render(page, [0, 0, 1024, 768], out, (out * 768) / 1024);
      for (const [[x, y], expected] of points) {
        const i = 4 * (Math.floor((y * out) / 1024) * out + Math.floor((x * out) / 1024));
        near(Array.from(shown.rgba.slice(i, i + 3)), expected, `level ${level} at ${x}, ${y}`);
      }
    }
    // Tile (3, 0) of level 0 is not written: white. Level 1 has it.
    assert.deepEqual(await colour(page, 900, 100), [255, 255, 255]);
    const { window } = lib.chooseLevel(page, [768, 0, 1024, 256], 128);
    assert.deepEqual(window, [384, 0, 512, 128]);
    const shown = await render(page, [768, 0, 1024, 256], 128, 128);
    near(Array.from(shown.rgba.slice(4 * (50 * 128 + 50), 4 * (50 * 128 + 50) + 3)), green, 'level 1 where level 0 has no tile');
    // The macro image, an IFD marked as reduced, is not a level; the label is a JPEG of the XML.
    near(await colour(macro, 100, 50), [120, 40, 160], 'macro');
    near(await colour(label, 60, 40), [40, 160, 220], 'label');
    assert.equal(label.info.compression, 'JPEG');
  }),
);

await test('Philips XML: detection, levels, images, and JPEG as TIFF', () => {
  const xml = (inner) => `<DataObject ObjectType="DPUfsImport">${inner}</DataObject>`;
  assert.equal(lib.isPhilips('Philips DP v1.0', xml('')), true);
  assert.equal(lib.isPhilips('Philips DP v1.0', '<?xml version="1.0"?>\n<DataObject ObjectType="DPUfsImport"/>'), true);
  assert.equal(lib.isPhilips('tifffile.py', xml('')), false);
  assert.equal(lib.isPhilips('Philips DP v1.0', '<DataObject ObjectType="Other"/>'), false);
  const scanned = (inner) =>
    xml(`<Attribute Name="PIM_DP_SCANNED_IMAGES"><Array><DataObject ObjectType="DPScannedImage">${inner}</DataObject></Array></Attribute>`);
  const representation = (number, spacing) =>
    `<DataObject ObjectType="PixelDataRepresentation"><Attribute Name="DICOM_PIXEL_SPACING">"${spacing}" "${spacing}"</Attribute><Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_NUMBER">${number}</Attribute></DataObject>`;
  const wsi = (representations) =>
    scanned(
      `<Attribute Name="PIM_DP_IMAGE_TYPE">WSI</Attribute><Attribute Name="DICOM_PIXEL_SPACING">"0.0005" "0.00025"</Attribute>` +
        `<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE"><Array>${representations}</Array></Attribute>`,
    );
  // Rows apart, then columns: x is the second.
  assert.deepEqual(lib.readPhilips(wsi('')).pixelSize, { x: 0.25e-6, y: 0.5e-6 });
  // Levels by their number, in any order; none if they do not make a pyramid.
  assert.deepEqual(lib.readPhilips(wsi(representation(1, 0.001) + representation(0, 0.00025))).downsamples, [1, 4]);
  assert.deepEqual(lib.readPhilips(wsi(representation(0, 0.00025) + representation(2, 0.001))).downsamples, []);
  assert.deepEqual(lib.readPhilips(wsi(representation(0, 0.001) + representation(1, 0.00025))).downsamples, []);
  assert.equal(lib.readPhilips('<Other/>'), undefined);
  // JPEGs: their size, and as TIFF.
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 80, 0, 120, 3]);
  assert.deepEqual(lib.jpegSize(jpeg), { width: 120, height: 80, components: 3 });
  assert.equal(lib.jpegSize(Uint8Array.from([1, 2, 3])), undefined);
  const tiffFile = new DataView(lib.tiffOfJpeg(jpeg));
  assert.deepEqual([tiffFile.getUint16(0), tiffFile.getUint16(2, true), tiffFile.getUint16(8, true)], [0x4949, 42, 10]);
  assert.equal(lib.tiffOfJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 80, 0, 120, 4])), undefined, 'CMYK');
  const images = lib.readPhilips(scanned(`<Attribute Name="PIM_DP_IMAGE_TYPE">MACROIMAGE</Attribute><Attribute Name="PIM_DP_IMAGE_DATA">/9j/\r\n4AAQ</Attribute>`)).images;
  assert.deepEqual(images.map((i) => [i.name, Array.from(i.jpeg.slice(0, 4))]), [['Macro', [0xff, 0xd8, 0xff, 0xe0]]]);
});

console.log('Leica SCN');
await test('leica.scn: regions and the macro as series, levels and channels as the XML says, focal planes as Z', () =>
  withFixture('leica.scn', async (tiff) => {
    const { stack } = tiff.info;
    assert.equal(stack.format, 'Leica SCN');
    assert.deepEqual(
      stack.series.map((s) => [s.name, s.firstPage, s.sizeX, s.sizeY, s.sizeC, s.sizeZ, s.sizeT, s.channels]),
      [
        ['Region 1', 0, 256, 192, 1, 1, 1, ['']],
        ['Region 2', 1, 128, 96, 2, 2, 1, ['DAPI', 'FITC']],
        ['Macro', 3, 160, 400, 1, 1, 1, ['']],
      ],
    );
    assert.deepEqual(stack.items, [['Barcode', 'SCN-42'], ['Slide', 'Test slide']]);
    assert.deepEqual(stack.series[0].items, [
      ['Objective', '20×'],
      ['Numerical aperture', '0.4'],
      ['Illumination', 'brightfield'],
      ['Scanner', 'Leica SCN400F 1.5.0 2011/09/07'],
      ['Position on the slide', '5.00 mm, 20.00 mm'],
    ]);
    assert.equal(stack.series[1].zStep, 1e-6);
    assert.equal(stack.series[0].acquired, '2026-11-30T10:00:00Z');
    // Every IFD is a level of a page: none is left as a page of its own.
    assert.equal(tiff.pages.length, 4);
    const [region, fluorescence0, fluorescence1, macro] = tiff.pages;
    assert.deepEqual(region.info.levels.map((l) => [l.width, l.height]), [[256, 192], [64, 48]]);
    assert.deepEqual(region.info.pixelSize, { x: 0.5e-6, y: 0.5e-6 });
    assert.equal(region.info.name, 'Region 1');
    assert.deepEqual(await lib.readPixel(region, 200, 150), [200, 150, 77]);
    for (const [z, page] of [fluorescence0, fluorescence1].entries()) {
      assert.deepEqual(page.info.plane, { series: 1, z, t: 0 });
      assert.equal(page.info.preferChannels, true);
      assert.deepEqual(page.info.bands, [
        { name: 'DAPI', color: [0, 0, 255] },
        { name: 'FITC', color: [0, 255, 0] },
      ]);
      assert.deepEqual(page.info.levels.map((l) => [l.width, l.height]), [[128, 96], [32, 24]]);
      assert.deepEqual(page.info.pixelSize, { x: 0.25e-6, y: 0.25e-6 });
      assert.deepEqual(await lib.readPixel(page, 5, 3), [100 * z + 8, 100 * z + 18]);
      // Each channel's reduced level, from the IFD the XML names.
      const reduced = await lib.readRegion(page, page.images[1], [0, 0, 32, 24], 32, 24, {}, [0, 1]);
      assert.deepEqual([reduced.data[0][3 * 32 + 5], reduced.data[1][3 * 32 + 5]], [100 * z + (20 + 12) % 10, 100 * z + 10 + (20 + 12) % 10]);
    }
    assert.deepEqual(macro.info.pixelSize, { x: 156.25e-6, y: 156.25e-6 });
    assert.deepEqual(macro.info.levels.map((l) => l.width), [160, 40]);
    assert.equal(stack.series[2].items.some(([key]) => key === 'Position on the slide'), false, 'the macro is the whole slide');
    // The XML is each page's description.
    assert.ok(macro.info.texts.some((text) => text.root === 'scn'));
  }),
);

await test('Leica XML: detection, schemas, and images it does not make', () => {
  const scn = (namespace, inner) => `<?xml version="1.0"?>\r\n<scn xmlns="http://www.leica-microsystems.com/scn/${namespace}"><collection sizeX="100" sizeY="100">${inner}</collection></scn>`;
  assert.equal(lib.isLeica(scn('2010/10/01', '')), true);
  assert.equal(lib.isLeica(scn('2010/03/10', '')), true);
  assert.equal(lib.isLeica('<scn xmlns="http://example.com/scn/2010/10/01"/>'), false);
  assert.equal(lib.isLeica('<OME/>'), false);
  const image = (dimensions) => `<image><pixels sizeX="10" sizeY="10">${dimensions}</pixels><view sizeX="100" sizeY="100" offsetX="0" offsetY="0"/></image>`;
  // An image without a full resolution is no image; none at all, no metadata.
  assert.equal(lib.readLeica(scn('2010/10/01', image('<dimension sizeX="5" sizeY="5" r="1" ifd="1"/>'))), undefined);
  const one = lib.readLeica(scn('2010/10/01', image('<dimension sizeX="10" sizeY="10" ifd="3"/>') + '<barcode>QUJD</barcode>'));
  assert.deepEqual([one.images[0].ifds, one.images[0].macro, one.images[0].name], [[3], true, 'Macro']);
  assert.deepEqual(one.items, [['Barcode', 'ABC']]);
  // Barcodes of the older schema are as written (it is not known whether they are base64).
  assert.deepEqual(lib.readLeica(scn('2010/03/10', image('<dimension sizeX="10" sizeY="10" ifd="0"/>') + '<barcode>QUJD</barcode>')).items, [['Barcode', 'QUJD']]);
});

console.log('Display');
const bandValue = (k, x, y) => x * (k + 1) * 100 + y * 7;
await test('multiband_u16.tif: one band, in grey or a colour map', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(page.info.colorModel, 'gray');
    assert.deepEqual(lib.selectableBands(page.info), [0, 1, 2, 3, 4]);
    assert.deepEqual(await lib.readPixel(page, 10, 60), [0, 1, 2, 3, 4].map((k) => bandValue(k, 10, 60)));
    // Band 4 (index 3), stretched over its own range (0 to 32041).
    const band = await renderFull(page, undefined, { bands: [3] });
    assert.deepEqual(band.ranges, [[0, bandValue(3, 79, 63)]]);
    assert.deepEqual(pixel(band, 40, 32), [129, 129, 129, 255]);
    const viridis = await renderFull(page, undefined, { bands: [0], colormap: 'viridis' });
    assert.deepEqual(pixel(viridis, 0, 0), [68, 1, 84, 255], 'the lowest value is the first colour');
    assert.deepEqual(pixel(viridis, 79, 63), [253, 231, 37, 255], 'the highest value is the last colour');
    return viridis;
  }),
);

await test('multiband_u16.tif: a composite stretches each band', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    const composite = await renderFull(page, undefined, { bands: [3, 2, 1] });
    assert.deepEqual(pixel(composite, 10, 60), [35, 36, 38, 255]);
    // A planar file: only the bands shown are read.
    assert.deepEqual(lib.viewOf(page, [3, 2, 1]).samples, [3, 2, 1]);
    // Bands the page does not have fall back to its own colours.
    assert.deepEqual(lib.validBands(page.info, [7]), []);
    assert.deepEqual(lib.validBands(page.info, [0, 1]), []);
    return composite;
  }),
);

await test('channels: the default colours, those a page has, and their ranges', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const info = tiff.pages[0].info;
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(lib.defaultChannelColor), [[0, 0, 255], [0, 255, 0], [255, 0, 0], [255, 0, 255], [0, 255, 255], [255, 255, 0]]);
    // Further channels: saturated colours, each different.
    const more = Array.from({ length: 10 }, (_, i) => lib.defaultChannelColor(6 + i));
    assert.ok(more.every((c) => Math.max(...c) === 255 && Math.min(...c) === 0), JSON.stringify(more));
    assert.equal(new Set(more.map(String)).size, 10);
    // Those of an RGB image: red, green and blue.
    await withFixture('rgb16_ranges.tif', async (rgb) => {
      assert.deepEqual([0, 1, 2].map((i) => lib.defaultChannelColor(i, rgb.pages[0].info)), [[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
    });
    const channel = (sample, range = null) => ({ sample, color: [255, 255, 255], range });
    assert.equal(lib.canShowChannels(info), true);
    assert.deepEqual(lib.validChannels(info, [channel(4), channel(7), channel(1)]).map((c) => c.sample), [4, 1]);
    // A page of one sample has no channels to show.
    await withFixture('gray16_deflate.tif', async (grey) => {
      assert.equal(lib.canShowChannels(grey.pages[0].info), false);
      assert.deepEqual(lib.validChannels(grey.pages[0].info, [channel(0)]), []);
    });
    // A channel's own range, or one from the contrast mode and its statistics.
    const stats = { min: 10, max: 900, p02: 50, p98: 800 };
    assert.deepEqual(lib.channelRanges(info, [channel(0, [5, 6]), channel(1)], 'minmax', [undefined, stats]), [[5, 6], [10, 900]]);
    assert.deepEqual(lib.channelRanges(info, [channel(1)], 'percentile', [stats]), [[50, 800]]);
    assert.deepEqual(lib.channelRanges(info, [channel(1)], 'full', []), [[0, 65535]]);
  }),
);

await test('channels are added in their colours', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    const [x, y] = [10, 60];
    const t = (k) => bandValue(k, x, y) / bandValue(k, 79, 63);
    // Bands 1 to 3 in blue, green and red: as the composite of bands 3, 2, 1. Only they are read.
    const channels = [0, 1, 2].map((sample) => ({ sample, color: lib.defaultChannelColor(sample), range: null }));
    assert.deepEqual(lib.viewOf(page, [], 'grey', channels).samples, [0, 1, 2]);
    const three = await renderFull(page, undefined, { channels });
    assert.deepEqual(pixel(three, x, y), [t(2), t(1), t(0)].map((v) => Math.round(v * 255)).concat(255));
    assert.deepEqual(pixel(three, x, y).slice(0, 3), pixel(await renderFull(page, undefined, { bands: [2, 1, 0] }), x, y).slice(0, 3));
    // Band 4 added in orange, with a range of its own: its colour in proportion, the sums clipped.
    const v = bandValue(3, x, y);
    const orange = { sample: 3, color: [255, 128, 0], range: [v - 1000, v + 1000] };
    const four = await renderFull(page, undefined, { channels: [...channels, orange] });
    assert.deepEqual(pixel(four, x, y), [Math.min(255, t(2) * 255 + 127.5), t(1) * 255 + 64, t(0) * 255].map(Math.round).concat(255));
    // Below a channel's range it adds nothing; above, its whole colour.
    const low = await renderFull(page, undefined, { channels: [{ ...orange, range: [v + 1, v + 2] }] });
    assert.deepEqual(pixel(low, x, y), [0, 0, 0, 255]);
    const high = await renderFull(page, undefined, { channels: [{ ...orange, range: [0, 1] }] });
    assert.deepEqual(pixel(high, x, y), [255, 128, 0, 255]);
    // No channel: nothing shown.
    const none = await renderFull(page, undefined, { channels: [] });
    assert.deepEqual(pixel(none, x, y), [0, 0, 0, 0]);
    return four;
  }),
);

await test('channels: NaN and NoData add nothing, and a pixel where all are is transparent', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    const channels = [
      { sample: 0, color: [255, 0, 0], range: [0, 10] },
      { sample: 1, color: [0, 0, 255], range: [0, 10] },
    ];
    const view = { ...lib.viewOf(page, [], 'grey', channels), noData: 99 };
    const data = [new Float32Array([NaN, 5, NaN, 99, 10]), new Float32Array([NaN, NaN, 10, 99, 5])];
    const rgba = lib.toRGBA(view, data, 5, [[0, 10], [0, 10]]);
    assert.deepEqual(Array.from(rgba), [0, 0, 0, 0, 128, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0, 255, 0, 128, 255]);
  }),
);

await test('a custom range maps its ends to black and white', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const result = await renderFull(tiff.pages[0], 'custom', { bands: [0], range: [1000, 3000] });
    assert.equal(pixel(result, 5, 10)[0], 0);
    assert.equal(pixel(result, 20, 0)[0], 128);
    assert.equal(pixel(result, 79, 63)[0], 255);
  }),
);

await test('an RGB picture is stretched with one range, keeping its colour balance', () =>
  withFixture('rgb16_ranges.tif', async (tiff) => {
    const page = tiff.pages[0];
    const natural = await renderFull(page);
    assert.deepEqual(natural.ranges, [[1000, 26300], [1000, 26300], [1000, 26300]]);
    assert.deepEqual(pixel(natural, 0, 0), [0, 192, 40, 255]);
    const composite = await renderFull(page, undefined, { bands: [0, 1, 2] });
    assert.deepEqual(pixel(composite, 0, 0), [0, 0, 0, 255]);
    assert.deepEqual(pixel(composite, 79, 63), [255, 255, 255, 255]);
  }),
);

await test('8-bit pictures are shown as stored, and can be stretched', () =>
  withFixture('geo_utm.tif', async (tiff) => {
    const page = tiff.pages[0];
    assert.equal(lib.isAdjustable(page.info, []), true);
    assert.equal(lib.isDataView(page.info, []), false);
    assert.equal(pixel(await renderFull(page), 40, 32)[0], 72);
    assert.equal(pixel(await renderFull(page, 'minmax'), 40, 32)[0], 129);
  }),
);

await test('histograms count every value once', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    const page = tiff.pages[0];
    await renderFull(page, undefined, { bands: [1] });
    const stats = page.sampleStats.get(1);
    const [counts] = lib.histograms([stats], stats.min, stats.max, 64);
    assert.equal(counts.length, 64);
    assert.equal(counts.reduce((a, b) => a + b, 0), 80 * 64);
    assert.ok(counts[0] > 0 && counts[63] > 0);
  }),
);

console.log('Georeferencing');
/** UTM from latitude and longitude, with Snyder's series (USGS Professional Paper 1395): independent of the code tested. */
function latLonToUtm(lat, lon, zone) {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const phi = (lat * Math.PI) / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const T = Math.tan(phi) ** 2;
  const C = ep2 * Math.cos(phi) ** 2;
  const A = (((lon - (zone * 6 - 183)) * Math.PI) / 180) * Math.cos(phi);
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const M =
    a *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi) -
      ((35 * e6) / 3072) * Math.sin(6 * phi));
  const x = k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120);
  const y =
    k0 *
    (M +
      N * Math.tan(phi) * ((A * A) / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 + ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720));
  return [x + 500000, lat < 0 ? y + 10000000 : y];
}

/** UTM zone as a Transverse Mercator projection. */
const utm = (zone, south) => ({ method: 'tm', lat0: 0, lon0: zone * 6 - 183, k0: 0.9996, fe: 500000, fn: south ? 10000000 : 0 });

await test('UTM to latitude and longitude', () => {
  // The CN Tower, as Wikipedia's article on UTM gives it.
  const [lat, lon] = lib.inverseProject(utm(17, false), lib.WGS84, 630084, 4833438);
  assert.ok(Math.abs(lat - 43.642567) < 2e-5 && Math.abs(lon + 79.387139) < 2e-5, `${lat}, ${lon}`);
  for (const [la, lo, zone] of [[21.0285, 105.8048, 48], [-33.8568, 151.2153, 56], [64.1, -21.9, 27], [-0.5, 32.2, 36], [45, 3.5, 31]]) {
    const [e, n] = latLonToUtm(la, lo, zone);
    const [la2, lo2] = lib.inverseProject(utm(zone, la < 0), lib.WGS84, e, n);
    assert.ok(Math.abs(la2 - la) < 1e-6 && Math.abs(lo2 - lo) < 1e-6, `(${la}, ${lo}) -> (${e}, ${n}) -> (${la2}, ${lo2})`);
  }
});

/**
 * Projected coordinates of EPSG systems, with the latitude and longitude PROJ 9.3
 * gives for them: on the system's own datum (longitude from Greenwich), then on
 * WGS 84 with the Helmert transformation in the table (the same as own when none).
 */
const EPSG_POINTS = [
  [2154, 652469.0227, 6862035.2594, 48.8566, 2.3522, 48.8566, 2.3522], // RGF93 v1 / Lambert-93 (LCC 2SP)
  [27700, 530269.9024, 179640.7174, 51.500188764, -0.122993435, 51.500699995, -0.124599987], // OSGB36 / British National Grid (TM)
  [5070, -762409.0478, 1893843.5996, 39.7392, -104.9903, 39.7392, -104.9903], // NAD83 / Conus Albers
  [3035, 4552036.4502, 3273268.2736, 52.52, 13.405, 52.52, 13.405], // ETRS89-extended / LAEA Europe
  [3031, 305467.1627, -1289201.5377, -77.85, 166.67, -77.85, 166.67], // WGS 84 / Antarctic Polar Stereographic (variant B)
  [5041, 2392767.6881, 1607232.3119, 85.0, 45.0, 85.0, 45.0], // WGS 84 / UPS North (E,N) (Polar Stereographic variant A)
  [3413, 142401.9812, -1627662.0927, 75.0, -40.0, 75.0, -40.0], // WGS 84 / NSIDC Sea Ice Polar Stereographic North
  [28992, 121290.5144, 487362.2766, 52.374112963, 4.892561384, 52.373100004, 4.892200001], // Amersfoort / RD New (Oblique Stereographic)
  [2056, 2600667.4753, 1199657.3164, 46.949322353, 7.448352213, 46.94800001, 7.447400007], // CH1903+ / LV95 (Hotine variant B)
  [3375, 410073.0009, 347389.5846, 3.139, 101.6869, 3.139, 101.6869], // GDM2000 / Peninsula RSO (Hotine variant A)
  [3078, 579337.5068, 439202.5849, 44.5, -85.0, 44.5, -85.0], // NAD83 / Michigan Oblique Mercator (Hotine variant A)
  [3395, 11869963.9074, 1204033.5066, 10.8231, 106.6297, 10.8231, 106.6297], // WGS 84 / World Mercator (variant A)
  [3388, 92.2652, 3819896.1969, 41.999985099, 51.001113612, 41.999988215, 50.999944988], // Pulkovo 1942 / Caspian Sea Mercator (variant B)
  [2046, -146865.3745, 3154770.9514, -28.5, 16.5, -28.5, 16.5], // Hartebeesthoek94 / Lo15 (TM south orientated)
  [2163, 0.0, -555797.9721, 40.0, -100.0, 40.0, -100.0], // US National Atlas Equal Area (LAEA on a sphere)
  [3973, 555269.8629, -961755.6145, 80.0, 30.0, 80.0, 30.0], // WGS 84 / NSIDC EASE-Grid North (spherical LAEA on an ellipsoid)
  [3405, 588565.3638, 2325647.3383, 21.029485989, 105.852317347, 21.028499996, 105.854200007], // VN-2000 / UTM zone 48N
  [26715, 479123.1082, 4980547.8219, 44.980020152, -93.264783933, 44.980020152, -93.264783933], // NAD27 / UTM zone 15N
  [27572, 794390.2834, 2087943.3904, 45.764023574, 4.836286471, 45.764, 4.835700007], // NTF (Paris) / Lambert zone II (Paris meridian)
  [2232, 3143339.8066, 1694535.4597, 39.7392, -104.9903, 39.7392, -104.9903], // NAD83 / Colorado Central (ftUS)
  [31467, 3477334.8112, 5552790.7531, 50.11206073, 8.683093804, 50.110900005, 8.682100002], // DHDN / 3-degree Gauss-Kruger zone 3
  [2193, 1748735.5531, 5427916.4789, -41.2865, 174.7762, -41.2865, 174.7762], // NZGD2000 / NZTM2000
];

/** Whether two latitude and longitude pairs are within tol degrees. */
function assertLatLon(actual, lat, lon, tol, what) {
  assert.ok(actual && Math.abs(actual[0] - lat) < tol && Math.abs(actual[1] - lon) < tol, `${what}: ${actual} vs ${lat}, ${lon}`);
}

await test('EPSG systems: latitude and longitude as PROJ gives them', () => {
  for (const [code, x, y, lat, lon, wlat, wlon] of EPSG_POINTS) {
    const system = lib.epsgProjected(code);
    assert.ok(system, `EPSG:${code}`);
    // Within a millimetre on the system's own datum…
    const own = lib.inverseProject(system.projection, system.datum, x * system.unit, y * system.unit);
    assertLatLon([own[0], own[1] + system.datum.pm], lat, lon, 1e-8, `EPSG:${code} own`);
    // …and on WGS 84.
    assertLatLon(lib.mapToLatLon({ kind: 'projected', ...system }, x, y), wlat, wlon, 1e-8, `EPSG:${code} WGS 84`);
  }
  assert.equal(lib.epsgProjected(5514), null); // Krovak: not computed
  assert.equal(lib.epsgProjected(1), null);
});

await test('datums: WGS 84, converted to it, or given as they are', () => {
  const conversion = (code) => ({ kind: 'projected', ...lib.epsgProjected(code) });
  assert.equal(lib.describeLatLonDatum(conversion(3395)), 'WGS 84');
  assert.equal(lib.describeLatLonDatum(conversion(2154)), 'WGS 84 (RGF93 v1 is taken as WGS 84: they differ by a few metres at most)');
  assert.equal(lib.describeLatLonDatum(conversion(3405)), 'WGS 84, converted from VN-2000 (Helmert transformation, accurate to about 1 m)');
  assert.equal(lib.describeLatLonDatum(conversion(26715)), 'NAD27 (no conversion to WGS 84 is known)');
  assert.equal(lib.latLonDatum(conversion(3405)), '');
  assert.equal(lib.latLonDatum(conversion(26715)), 'NAD27');
  assert.equal(lib.describeProjection(conversion(2056)), 'Hotine Oblique Mercator');
  assert.equal(lib.describeProjection(conversion(2154)), 'Lambert Conformal Conic (two standard parallels)');
});

/** GeoKeys as readGeoKeys gives them. */
const geoKeys = (entries) => new Map(Object.entries(entries).map(([key, value]) => [Number(key), value]));

await test('user-defined systems: the GeoKeys of each projection', () => {
  const point = (code) => EPSG_POINTS.find((p) => p[0] === code);
  const cases = [
    // Lambert-93 with its false origin (ProjFalseOrigin*), as GDAL writes LCC 2SP.
    [2154, { 3075: 8, 3078: 49, 3079: 44, 3085: 46.5, 3084: 3, 3086: 700000, 3087: 6600000, 2048: 4171 }],
    // Conus Albers with natural origin keys, as GDAL writes Albers, in US survey feet.
    [5070, { 3075: 11, 3078: 29.5, 3079: 45.5, 3081: 23, 3080: -96, 3082: 0, 3083: 0, 3076: 9003, 2048: 4269 }, 1200 / 3937],
    // Polar Stereographic variant B: GDAL gives the standard parallel as the latitude of origin.
    [3031, { 3075: 15, 3081: -71, 3095: 0, 3092: 1, 3082: 0, 3083: 0, 2048: 4326 }],
    // UPS North: variant A, at the pole with a scale.
    [5041, { 3075: 15, 3081: 90, 3095: 0, 3092: 0.994, 3082: 2000000, 3083: 2000000, 2048: 4326 }],
    [28992, { 3075: 16, 3081: 52.156160556, 3080: 5.387638889, 3092: 0.9999079, 3082: 155000, 3083: 463000, 2048: 4289 }],
    // Hotine variant B (libgeotiff's code 9815), with the rectified grid angle.
    [2056, { 3075: 9815, 3089: 46.952405556, 3088: 7.439583333, 3094: 90, 3096: 90, 3093: 1, 3082: 2600000, 3083: 1200000, 2048: 4150 }],
    // Hotine variant A (code 3); the rectified grid angle defaults to the azimuth.
    [3078, { 3075: 3, 3089: 45.30916666666666, 3088: -86, 3094: 337.25556, 3093: 0.9996, 3082: 2546731.496, 3083: -4354009.816, 2048: 4269 }],
    [3035, { 3075: 10, 3089: 52, 3088: 10, 3082: 4321000, 3083: 3210000, 2048: 4258 }],
    [3388, { 3075: 7, 3078: 42, 3080: 51, 3082: 0, 3083: 0, 2048: 4284 }],
    // Lambert Conformal Conic 1SP in grads, on the Paris meridian.
    [27572, { 3075: 9, 3081: 52, 3080: 0, 3092: 0.99987742, 3082: 600000, 3083: 2200000, 2048: 4807, 2054: 9105 }],
    // A UTM zone by its EPSG code (ProjectionGeoKey).
    [3405, { 3072: 32767, 3074: 16048, 2048: 4756 }],
    // Transverse Mercator south orientated.
    [2046, { 3075: 27, 3081: 0, 3080: 15, 3092: 1, 3082: 0, 3083: 0, 2048: 4148 }],
  ];
  for (const [code, entries, footFactor] of cases) {
    const [, x, y, lat, lon] = point(code);
    const conversion = lib.latLonConversion(geoKeys(entries), false);
    assert.equal(conversion?.kind, 'projected', `like EPSG:${code}`);
    const unit = footFactor ?? 1;
    assert.equal(conversion.unit, unit);
    const own = lib.inverseProject(conversion.projection, conversion.datum, x, y);
    assertLatLon([own[0], own[1] + conversion.datum.pm], lat, lon, 1e-8, `like EPSG:${code}`);
  }
  // Unknown projections, and units, give no latitude and longitude.
  assert.equal(lib.latLonConversion(geoKeys({ 3075: 23, 2048: 4326 }), false), null);
  assert.equal(lib.latLonConversion(geoKeys({ 3075: 1, 3076: 9999, 2048: 4326 }), false), null);
  assert.equal(lib.latLonConversion(geoKeys({ 3075: 1 }), false), null);
});

await test('user-defined datums: by parts, and with their own shift to WGS 84', () => {
  const [, x, y, , , wlat, wlon] = EPSG_POINTS.find((p) => p[0] === 3405);
  // VN-2000 / UTM zone 48N with a user-defined datum: the WGS 84 ellipsoid and the shift (GeogTOWGS84GeoKey).
  const toWgs84 = [-191.90441429, -39.30318279, -111.45032835, 0.00928836, -0.01975479, 0.00427372, 0.252906278];
  const keys = geoKeys({ 3075: 1, 3081: 0, 3080: 105, 3092: 0.9996, 3082: 500000, 3083: 0, 2048: 32767, 2049: 'GCS Name = VN-2000|', 2056: 7030, 2062: toWgs84 });
  const conversion = lib.latLonConversion(keys, false);
  assert.equal(conversion.datum.name, 'VN-2000');
  assertLatLon(lib.mapToLatLon(conversion, x, y), wlat, wlon, 1e-8, 'shift in the file');
  assert.equal(lib.describeLatLonDatum(conversion), 'WGS 84, converted from VN-2000 (Helmert transformation)');
  // An ellipsoid by its axes; no shift known.
  const byAxes = lib.latLonConversion(geoKeys({ 3075: 1, 3080: 105, 3092: 0.9996, 3082: 500000, 2048: 32767, 2057: 6378137, 2059: 298.257223563 }), false);
  assert.equal(byAxes.datum.f, 1 / 298.257223563);
  assert.equal(lib.latLonDatum(byAxes), 'a user-defined datum');
  // A datum by its code.
  assert.equal(lib.latLonConversion(geoKeys({ 3075: 1, 3080: 105, 3092: 0.9996, 3082: 500000, 2048: 32767, 2050: 6756 }), false).datum.name, 'VN-2000');
  // Geographic coordinates on VN-2000: shown converted, with the datum of the file's own.
  const geographic = lib.latLonConversion(geoKeys({ 2048: 4756 }), true);
  assert.equal(geographic.datum.name, 'VN-2000');
  assert.equal(lib.latLonIsMap(geographic), false);
  assert.equal(lib.latLonIsMap(lib.latLonConversion(geoKeys({ 2048: 4326 }), true)), true);
});

await test('geo_utm.tif: map coordinates in metres, and latitude and longitude', () =>
  withFixture('geo_utm.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    assert.deepEqual(geo.transform, [630000, 10, 0, 4834000, 0, -10]);
    assert.equal(geo.crs, 'EPSG:32617');
    assert.equal(geo.crsName, 'WGS 84 / UTM zone 17N');
    assert.equal(geo.units, 'metre');
    assert.deepEqual(geo.latLon.projection, utm(17, false));
    assert.equal(geo.latLon.datum.name, 'WGS 84');
    // The centre of pixel (8, 56) is at (630085, 4833435).
    assert.equal(lib.describeLocation(geo, 8, 56), '630085, 4833435 m · 43.642535° N, 79.387131° W');
  }),
);

await test('geo_wgs84_point.tif: longitude and latitude of pixel centres (PixelIsPoint)', () =>
  withFixture('geo_wgs84_point.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    assert.equal(geo.crs, 'EPSG:4326');
    assert.equal(geo.units, 'degree');
    assert.equal(geo.latLon.kind, 'geographic');
    assert.equal(geo.latLon.unit, 1);
    assert.deepEqual(geo.latLon.datum.toWgs84, []);
    assert.equal(lib.describeLocation(geo, 0, 0), '21.000000° N, 105.000000° E');
    assert.equal(lib.describeLocation(geo, 10, 20), '20.800000° N, 105.100000° E');
  }),
);

await test('geo_rotated_mercator.tif: a rotated grid in Web Mercator', () =>
  withFixture('geo_rotated_mercator.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    const t = geo.transform;
    assert.ok(Math.abs(t[1] - 2 * Math.cos(Math.PI / 6)) < 1e-9 && Math.abs(t[2] + 1) < 1e-9 && t[0] === 11686000, String(t));
    assert.deepEqual(geo.latLon, { kind: 'webMercator' });
    assert.deepEqual(lib.mapToLatLon(geo.latLon, 20037508.342789244, 0).map((v) => Math.round(v * 1e6) / 1e6), [0, 180]);
    const [lat, lon] = lib.mapToLatLon(geo.latLon, ...lib.pixelToMap(geo, 0, 0));
    assert.ok(Math.abs(lon - 104.97712) < 1e-5 && Math.abs(lat - 20.99263) < 1e-5, `${lat}, ${lon}`);
  }),
);

await test('geo_lambert93.tif: a system given by its EPSG code only', () =>
  withFixture('geo_lambert93.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    assert.equal(geo.crs, 'EPSG:2154');
    assert.equal(geo.units, 'metre');
    // PROJ: (652085, 6861935) is at 48.8556699° N, 2.3469777° E.
    assert.equal(lib.describeLocation(geo, 8, 56), '652085, 6861935 m · 48.855670° N, 2.346978° E');
  }),
);

await test('geo_vn2000_tm3.tif: a user-defined Transverse Mercator on VN-2000, converted to WGS 84', () =>
  withFixture('geo_vn2000_tm3.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    assert.equal(geo.crs, '');
    assert.deepEqual(geo.latLon.projection, { method: 'tm', lat0: 0, lon0: 105.75, k0: 0.9999, fe: 500000, fn: 0 });
    // PROJ: on VN-2000 (603085, 1191435) is at 10.7733522° N, 106.6925873° E; on WGS 84
    // (VN-2000 to WGS 84 (2)), 10.7723338° N, 106.6943735° E: some 200 m away.
    assert.equal(lib.describeLocation(geo, 8, 56), '603085, 1191435 m · 10.772334° N, 106.694373° E');
  }),
);

await test('geo_nad27_utm.tif: latitude and longitude on NAD27, which has no conversion to WGS 84 here', () =>
  withFixture('geo_nad27_utm.tif', async (tiff) => {
    const { geo } = tiff.pages[0].info;
    assert.equal(geo.crs, 'EPSG:26715');
    assert.equal(geo.units, 'metre');
    // PROJ: (479085, 4980435) is at 44.9790034° N, 93.2652626° W on NAD27.
    assert.equal(lib.describeLocation(geo, 8, 56), '479085, 4980435 m · 44.979003° N, 93.265263° W (NAD27)');
  }),
);

await test('files without georeferencing have none', () =>
  withFixture('multiband_u16.tif', async (tiff) => {
    assert.equal(tiff.pages[0].info.geo, null);
  }),
);

console.log('Text tags');

await test('the kind of a text: XML, HTML or plain', () => {
  const cases = [
    ['Aperio Image Library v12.0.15 | 46000x32914', 'text'],
    ['ImageJ=1.54f\nimages=3\nchannels=3', 'text'],
    ['<5 µm wide', 'text'],
    ['  <?xml version="1.0"?>\n<!-- made by hand --><OME xmlns="x"/>', 'xml'],
    ['\uFEFF<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"/>', 'xml'],
    ['<GDALMetadata><Item name="A">1</Item></GDALMetadata>', 'xml'],
    ['<!DOCTYPE html><title>Report</title>', 'html'],
    ['<?xml version="1.0"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x.dtd"><html/>', 'html'],
    ['<p>Exposure <b>12 ms</b></p>', 'html'],
    ['<TABLE><TR><TD>a</TD></TR></TABLE>', 'html'],
  ];
  for (const [text, kind] of cases) assert.equal(lib.textKind(text), kind, text);
  assert.equal(lib.rootElementName('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY b "c>">]><a:b x="1">'), 'a:b');
});

await test('XML is parsed leniently', () => {
  const tree = lib.parseXml(
    '<?xml version="1.0"?><!-- note --><a x="1 &lt; 2" y=\'q"\' z=bare>' +
      'one &amp; two &#233;&#x4E2D; &nbsp;<b/><![CDATA[<raw> & text]]><c>unclosed<d>deep</c>' +
      '</nothing>tail < 3</a>',
  );
  assert.deepEqual(tree, [
    { type: 'instruction', text: 'xml version="1.0"' },
    { type: 'comment', text: ' note ' },
    {
      type: 'element',
      name: 'a',
      attributes: [['x', '1 < 2'], ['y', 'q"'], ['z', 'bare']],
      children: [
        { type: 'text', text: 'one & two é中 &nbsp;' },
        { type: 'element', name: 'b', attributes: [], children: [] },
        { type: 'text', text: '<raw> & text' },
        {
          type: 'element',
          name: 'c',
          attributes: [],
          children: [
            { type: 'text', text: 'unclosed' },
            { type: 'element', name: 'd', attributes: [], children: [{ type: 'text', text: 'deep' }] },
          ],
        },
        { type: 'text', text: 'tail < 3' },
      ],
    },
  ]);
  assert.equal(lib.parseXml('no markup here'), null);
  // A tag cut short at the end of the text, and nesting deeper than the limit.
  assert.equal(lib.parseXml('<a><b x="1')[0].children[0].name, 'b');
  const deep = lib.parseXml('<e>'.repeat(lib.MAX_XML_DEPTH + 50));
  let depth = 0;
  for (let node = deep[0]; node.children.length; node = node.children[node.children.length - 1]) depth++;
  assert.equal(depth, lib.MAX_XML_DEPTH);
});

await test('HTML is read as text: headings, paragraphs, list items, table rows', () => {
  const html =
    '<!DOCTYPE html><HTML><head><title>Scan &amp; report</title><style>p { color: red }</style>' +
    '<script>if (a < b && c) document.write("<p>no</p>")</script></head><body>' +
    '<h2>Settings</h2><p>Objective <b>40x</b> <i>oil</i>, 37&deg;C&nbsp;&plusmn;&#160;1<br>second line' +
    '<p>Unclosed paragraph<div>Block<img src="x" onerror="alert(1)">after</div>' +
    '<table><tr><th>Exposure<td>12 ms<tr><td>Gain<td>2.5</table>' +
    '<ul><li>One<li>Two <a href="https://example.com/a">link</a><ul><li>Nested</ul><li>Three</ul>' +
    '<pre>\n  x = 1\n  y = 2\n</pre><p>A <a href="https://example.com/b">https://example.com/b</a></p></body></HTML>';
  assert.deepEqual(lib.htmlRows(html), [
    { kind: 'heading', text: 'Scan & report' },
    { kind: 'heading', text: 'Settings' },
    // (No-break spaces are spaces in text shown.)
    { kind: 'text', text: 'Objective 40x oil, 37°C ± 1' },
    { kind: 'text', text: 'second line' },
    { kind: 'text', text: 'Unclosed paragraph' },
    { kind: 'text', text: 'Blockafter' },
    { kind: 'row', cells: ['Exposure', '12 ms'] },
    { kind: 'row', cells: ['Gain', '2.5'] },
    { kind: 'item', text: 'One' },
    { kind: 'item', text: 'Two link (https://example.com/a)' },
    { kind: 'item', text: 'Nested' },
    { kind: 'item', text: 'Three' },
    { kind: 'pre', text: '  x = 1\n  y = 2' },
    { kind: 'text', text: 'A https://example.com/b' },
  ]);
  // In XML, names keep their case and white space between elements is dropped.
  assert.deepEqual(lib.parseXml('<A> <b>x</b> </A>'), [
    { type: 'element', name: 'A', attributes: [], children: [{ type: 'element', name: 'b', attributes: [], children: [{ type: 'text', text: 'x' }] }] },
  ]);
});

await test('XML written on one line is indented', () => {
  const text = '<?xml version="1.0"?><r a="&quot;x&quot;"><s>short</s><t><u/>text\n  on lines</t><!--c--></r>';
  assert.equal(lib.isCompactXml(text), true);
  assert.equal(
    lib.formatXml(lib.parseXml(text)),
    [
      '<?xml version="1.0"?>',
      '<r a="&quot;x&quot;">',
      '  <s>short</s>',
      '  <t>',
      '    <u/>',
      '    text',
      '    on lines',
      '  </t>',
      '  <!--c-->',
      '</r>',
    ].join('\n'),
  );
  assert.equal(lib.isCompactXml('<r>\n  <s>a</s>\n  <s>b</s>\n</r>'), false);
});

await test('text tags: their kind, root, length and start, and their whole text', () =>
  withFixture('meta_ome.tif', async (tiff) => {
    const [description, software] = tiff.pages[0].info.texts;
    assert.equal(description.label, 'Description');
    assert.equal(description.kind, 'xml');
    assert.equal(description.root, 'OME');
    assert.ok(description.length > 30000);
    assert.equal(description.preview.length, 1501);
    assert.equal(software.label, 'Software');
    assert.equal(software.preview, 'tifffile.py');
    // An OME-TIFF: its three channels, in three IFDs, are one page, which shows the first IFD's texts.
    assert.equal(tiff.pages.length, 1);
    assert.deepEqual(tiff.info.stack.series.map((s) => [s.name, s.sizeC]), [['cells', 3]]);
    const whole = await lib.readTextTag(tiff.pages[0].images[0], 270);
    assert.equal(whole.length, description.length);
    assert.match(whole, /PhysicalSizeXUnit="µm"/, 'UTF-8 in an ASCII tag');
    assert.match(whole, /Imaged at 37 °C<\/Value>/);
  }),
);

await test('XMP and GDAL metadata are text tags too', () =>
  withFixture('meta_xmp_gdal.tif', async (tiff) => {
    const texts = tiff.pages[0].info.texts;
    assert.deepEqual(
      texts.map((t) => [t.label, t.kind, t.root ?? '']),
      [['Description', 'text', ''], ['Software', 'text', ''], ['XMP', 'xml', 'x:xmpmeta'], ['GDAL metadata', 'xml', 'GDALMetadata']],
    );
    const xmp = await lib.readTextTag(tiff.pages[0].images[0], 700);
    assert.match(xmp, /<dc:title>Größe<\/dc:title>/, 'XMP bytes are UTF-8');
    assert.ok(xmp.endsWith('<?xpacket end="w"?>'));
    assert.deepEqual(tiff.pages[0].info.tags.map(([label]) => label), ['Resolution']);
  }),
);

await test('a long plain description is cut in its start, not in its whole text', () =>
  withFixture('meta_long_text.tif', async (tiff) => {
    const [description] = tiff.pages[0].info.texts;
    assert.equal(description.kind, 'text');
    assert.ok(description.length > 5000);
    assert.equal(description.preview, `${description.preview.slice(0, 1500)}…`);
    const whole = await lib.readTextTag(tiff.pages[0].images[0], 270);
    assert.ok(whole.endsWith('line 199: setting 1393 applied'));
  }),
);

await test('GDAL metadata: band names, scale, offset and unit, and other items', () =>
  withFixture('gdal_scaled_elevation.tif', async (tiff) => {
    const page = tiff.pages[0].info;
    assert.deepEqual(page.sampleLabels, ['Elevation']);
    assert.deepEqual(page.bands, [{ name: 'Elevation', scale: 0.01, offset: 100, unit: 'm', items: [['SOURCE', 'survey 2026']] }]);
    assert.deepEqual(page.gdalItems, [['AREA_OR_POINT', 'Area'], ['PROVENANCE: SURVEY', 'Flight 7']]);
    assert.equal(lib.measured(page, 0, 1234), 112.34);
    assert.deepEqual(lib.sharedScaling(page, [0]), { scale: 0.01, offset: 100, unit: 'm' });
    // The tag is a text tag too.
    assert.deepEqual(page.texts.map((t) => [t.label, t.kind, t.root]), [['Software', 'text', undefined], ['GDAL metadata', 'xml', 'GDALMetadata']]);
  }),
);

await test('GDAL metadata: names without a role, items of a domain, bands the image lacks', () =>
  withFixture('gdal_bands.tif', async (tiff) => {
    const page = tiff.pages[0].info;
    assert.deepEqual(page.sampleLabels, ['Blue', 'Green', 'Red', 'NIR']);
    assert.deepEqual(page.bands[3], { name: 'NIR', scale: 0.0001, offset: -0.1, items: [['IMAGERY: WAVELENGTH', '842']] });
    assert.equal(page.bands.length, 4);
    assert.ok(Math.abs(lib.measured(page, 2, 3000) - 0.2) < 1e-12);
    assert.deepEqual(lib.sharedScaling(page, [0, 1, 2]), { scale: 0.0001, offset: -0.1, unit: '' });
    // Bands scaled otherwise, or a scale that turns values round, share no scaling.
    const mixed = { ...page, bands: [{ scale: 2 }, { scale: 3 }] };
    assert.deepEqual(lib.sharedScaling(mixed, [0, 1]), { scale: 1, offset: 0, unit: '' });
    assert.deepEqual(lib.sharedScaling({ ...page, bands: [{ scale: -1 }] }, [0]), { scale: 1, offset: 0, unit: '' });
    // NoData and NaN are not scaled.
    assert.equal(lib.measured({ ...page, noData: 0 }, 0, 0), 0);
    assert.ok(Number.isNaN(lib.measured(page, 0, NaN)));
  }),
);

console.log('Overviews');
await test('overview_f32.tif: views of a large page without levels, from its overview', () =>
  withFixture('overview_f32.tif', async (tiff) => {
    const page = tiff.pages[0];
    const size = lib.overviewSize(page);
    assert.deepEqual(size, { width: 2048, height: 683 });
    const { image, window } = lib.chooseLevel(page, [0, 0, 3000, 1000], size.width);
    const region = await lib.readRegion(page, image, window, size.width, size.height);
    lib.keepOverview(page, [0], region.data, size.width, size.height);
    // Detail the overview has (or not).
    assert.equal(lib.overviewServes(page, [0, 0, 3000, 1000], 1024), true);
    assert.equal(lib.overviewServes(page, [0, 0, 1000, 1000], 1000), false);
    // Made from the overview, or averaged from the file: the same but for rounding, and
    // a pixel or so where the NaN square's edge falls.
    for (const [w, ow, oh] of [[[0, 0, 3000, 1000], 300, 100], [[1000, 300, 1800, 800], 160, 100], [[0, 0, 3000, 1000], 47, 16]]) {
      const fromOverview = lib.readOverview(page, page.overview, w, ow, oh, [0])[0];
      const direct = (await lib.readRegion(page, page.images[0], w, ow, oh)).data[0];
      let far = 0;
      let nanEdge = 0;
      for (let i = 0; i < ow * oh; i++) {
        if (Number.isNaN(fromOverview[i]) !== Number.isNaN(direct[i])) nanEdge++;
        else if (Math.abs(fromOverview[i] - direct[i]) > 2) far++;
      }
      assert.equal(far, 0, `${w} -> ${ow}x${oh}: ${far} values differ by more than 2`);
      assert.ok(nanEdge <= ow + oh, `${w} -> ${ow}x${oh}: ${nanEdge} NaN mismatches`);
    }
    // An overview being read: rows past its data are not read yet.
    const partial = { width: size.width, height: size.height, data: new Map([[0, region.data[0].subarray(0, size.width * 100)]]) };
    const top = lib.readOverview(page, partial, [0, 0, 3000, 1000], 300, 100, [0])[0];
    assert.ok(!Number.isNaN(top[0]) && Number.isNaN(top[300 * 99]), 'unread rows are empty');
    lib.dropOverview(page);
    assert.equal(page.overview, undefined);
  }),
);

await test('pages with small pyramid levels need no overview', () =>
  withFixture('pyramid_bigtiff.tif', async (tiff) => {
    assert.equal(lib.overviewSize(tiff.pages[0]), undefined);
  }),
);

console.log('Decoder threads');

await test('averaging: each output pixel is the mean of the pixels it covers, across block edges', async () => {
  for (const [name, samples] of [
    ['rgb8_tiled_lzw_pred.tif'],
    ['xy_rgb_large.tif'],
    ['rgb8_planar_separate.tif'],
    ['float32_nan_zstd_pred.tif'],
    // Separate planes, compressed: a tile's planes are decoded (and summed) together.
    ['planar_u16_lzw_nodata.tif', [0, 1, 2, 3]],
    ['planar_u16_lzw_nodata.tif', [3, 0, 2]],
    ['planar_f32_strips_nan.tif'],
  ]) {
    await withFixture(name, async (tiff) => {
      const page = tiff.pages[0];
      const image = page.images[0];
      const { width, height } = page.info;
      const full = await lib.readRegion(page, image, [0, 0, width, height], width, height, {}, samples);
      const integers = page.info.sampleFormatCode !== 3;
      // In place (fewer than 4 pixels per output pixel), and block by block.
      for (const [x0, y0, x1, y1, ow, oh] of [
        [0, 0, width, height, Math.round(width / 1.5), Math.round(height / 1.5)],
        [7, 5, width - 3, height - 9, 37, 23],
        [0, 0, width, height, Math.round(width / 6.3), Math.round(height / 5.1)],
      ]) {
        const region = await lib.readRegion(page, image, [x0, y0, x1, y1], ow, oh, {}, samples);
        for (let s = 0; s < full.data.length; s++) {
          const sums = new Float64Array(ow * oh);
          const magnitudes = new Float64Array(ow * oh);
          const counts = new Uint32Array(ow * oh);
          for (let y = y0; y < y1; y++) {
            const oy = Math.min(oh - 1, Math.floor(((y - y0) * oh) / (y1 - y0)));
            for (let x = x0; x < x1; x++) {
              // Pixels whose first sample is NaN or NoData are left out.
              const first = full.data[0][y * width + x];
              if (Number.isNaN(first) || first === page.noDataSample) continue;
              const o = oy * ow + Math.min(ow - 1, Math.floor(((x - x0) * ow) / (x1 - x0)));
              sums[o] += full.data[s][y * width + x];
              magnitudes[o] += Math.abs(full.data[s][y * width + x]);
              counts[o]++;
            }
          }
          for (let o = 0; o < ow * oh; o++) {
            const want = counts[o] ? Math.fround(sums[o] / counts[o]) : NaN;
            const got = region.data[s][o];
            // Floating point values are added up in single precision: within its rounding
            // of the size of the values (their mean can be much smaller, where signs differ).
            const close = integers
              ? Object.is(got, want)
              : Object.is(got, want) || Math.abs(got - want) <= 4e-6 * (magnitudes[o] / counts[o]);
            assert.ok(close, `${name} ${samples ?? ''} [${x0}, ${y0}, ${x1}, ${y1}] -> ${ow} x ${oh}, sample ${s}, pixel ${o}: ${got}, want ${want}`);
          }
        }
      }
    });
  }
});

/**
 * Reads each page of a fixture as the viewer can: a view of the whole page
 * (downsampled, from a pyramid level, or decoded at reduced size), its top left
 * corner at full size, and a pixel. Errors are part of the result.
 */
async function readAll(name) {
  const tiff = await openFixture(name);
  const out = [];
  try {
    for (const page of tiff.pages) {
      if (page.info.unsupported) {
        out.push(`unsupported: ${page.info.unsupported}`);
        continue;
      }
      const { width, height } = page.info;
      const scale = Math.min(1, 160 / Math.max(width, height));
      const views = [[[0, 0, width, height], Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]];
      if (scale < 1) views.push([[0, 0, Math.min(width, 64), Math.min(height, 64)], Math.min(width, 64), Math.min(height, 64)]);
      for (const [window, ow, oh] of views) {
        try {
          const { image, window: levelWindow } = lib.chooseLevel(page, window, ow);
          const region = await lib.readRegion(page, image, levelWindow, ow, oh);
          out.push(...region.data.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')));
        } catch (error) {
          out.push(`error: ${error.message}`);
        }
      }
      out.push(JSON.stringify(await lib.readPixel(page, width >> 1, height >> 1).catch((error) => `error: ${error.message}`)));
    }
  } finally {
    await tiff.close();
  }
  return out;
}

await test('every compression decodes the same from what a thread is sent', async () => {
  const sent = new Set();
  // A stand-in for the decoder threads (pool.ts): each block is decoded with a
  // decoder made from a copy of what a thread is sent, never with `here`, and
  // summed there when asked.
  const threads = {
    async decode(task) {
      const { spec, buffers, reduction, sums } = structuredClone({ spec: task.spec, buffers: task.buffers, reduction: task.reduction, sums: task.sums });
      sent.add(spec.compression);
      const decoder = await lib.createBlockDecoder(spec);
      const data = [];
      for (const buffer of buffers) data.push(await (reduction === 1 ? decoder.decode(buffer) : decoder.decodeScaled(buffer, reduction)));
      return { data, sums: sums && lib.sumBlock(sums, data) };
    },
  };
  try {
    for (const name of readdirSync(fixtures).filter((n) => /\.(tif|svs)$/.test(n))) {
      // Each way on the file opened afresh: no block comes from the other's caches.
      lib.setDecodeThreads(undefined);
      const here = await readAll(name);
      lib.setDecodeThreads(threads);
      const elsewhere = await readAll(name);
      assert.ok(here.some((v) => !v.startsWith('unsupported: ')) || /^jpegxl_(float32|rgba)\./.test(name), `${name}: nothing read`);
      assert.deepEqual(elsewhere, here, `${name} decodes differently on a thread`);
    }
  } finally {
    lib.setDecodeThreads(undefined);
  }
  // Uncompressed blocks stay: there is nothing to decode. (WebP needs a browser: see the browser tests.)
  assert.deepEqual([...sent].sort((a, b) => a - b), [2, 3, 4, 5, 7, 8, 32773, 32946, 33003, 33005, 34712, 34887, 34925, 50000, 50002, 52546]);
});

/**
 * Stand-ins for decoder threads in Node, which DecodePool starts as workers:
 * each decodes (and sums) what it is sent (a structured clone) as a thread does.
 * They start after `readyAfter` ms (or at once), and fail (an error event, as a
 * crash) once they have had `failAfter` tasks.
 */
function fakeThreads({ failAfter = Infinity, readyAfter = 0 } = {}) {
  const started = [];
  class FakeThread {
    constructor(url, options) {
      assert.equal(options.name, 'tiff-decoder');
      this.blocks = 0;
      this.terminated = false;
      started.push(this);
      if (readyAfter) setTimeout(() => this.reply({ type: 'ready' }), readyAfter);
      else queueMicrotask(() => this.reply({ type: 'ready' }));
    }
    reply(data) {
      if (!this.terminated) this.onmessage?.({ data });
    }
    postMessage(message) {
      const { type, id, spec, buffers, reduction, sums } = structuredClone(message);
      if (type !== 'decode') return;
      if (++this.blocks > failAfter) {
        setTimeout(() => this.terminated || this.onerror?.({ preventDefault() {} }), 1);
        return;
      }
      if (sums) this.summed = (this.summed ?? 0) + 1;
      if (sums && buffers.length > 1) this.summedTogether = (this.summedTogether ?? 0) + 1;
      (async () => {
        try {
          const decoder = await lib.createBlockDecoder(spec);
          const data = [];
          for (const buffer of buffers) data.push(await (reduction === 1 ? decoder.decode(buffer) : decoder.decodeScaled(buffer, reduction)));
          this.reply({ type: 'decoded', id, data, sums: sums && lib.sumBlock(sums, data) });
        } catch (error) {
          this.reply({ type: 'failed', id, message: error.message });
        }
      })();
    }
    terminate() {
      this.terminated = true;
    }
  }
  return { FakeThread, started };
}

/** Reads a fixture with blocks decoded by a DecodePool of `size` threads made by `Thread`. */
async function readWithPool(name, Thread, size) {
  const saved = globalThis.Worker;
  globalThis.Worker = Thread;
  const pool = new lib.DecodePool(new Blob(['']), size, async () => new ArrayBuffer(0));
  lib.setDecodeThreads(pool);
  try {
    return await readAll(name);
  } finally {
    lib.setDecodeThreads(undefined);
    pool.close();
    globalThis.Worker = saved;
  }
}

await test('a region averages to the same values, whichever blocks are summed on threads', async () => {
  // Every other block summed on a "thread" (from a copy of what it is sent), the others here.
  let odd = false;
  const threads = {
    async decode(task, here) {
      const data = await here();
      odd = !odd;
      return { data, sums: task.sums && odd ? lib.sumBlock(structuredClone(task.sums), data) : undefined };
    },
  };
  for (const [name, sampleSets = [undefined]] of [
    ['overview_f32.tif'],
    ['float32_nan_zstd_pred.tif'],
    ['xy_rgb_large.tif'],
    ['jpeg2000_gray16.tif'],
    ['planar_u16_lzw_nodata.tif', [[0, 1, 2, 3], [3, 0, 2], [1]]],
    ['planar_f32_strips_nan.tif'],
    ['planar_sparse_u16.tif'],
  ]) {
    const reads = async () => {
      const tiff = await openFixture(name);
      try {
        const page = tiff.pages[0];
        const { width, height } = page.info;
        const out = [];
        for (const samples of sampleSets) {
          for (const [window, ow, oh] of [
            [[0, 0, width, height], Math.round(width / 4.3), Math.round(height / 4.7)],
            [[13, 7, width - 5, height - 11], 29, 17],
          ]) {
            const { image, window: levelWindow } = lib.chooseLevel(page, window, ow);
            const region = await lib.readRegion(page, image, levelWindow, ow, oh, {}, samples);
            out.push(...region.data.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)));
          }
        }
        return out;
      } finally {
        await tiff.close();
      }
    };
    const here = await reads();
    lib.setDecodeThreads(threads);
    try {
      const mixed = await reads();
      mixed.forEach((values, i) => assert.ok(values.equals(here[i]), `${name}: read ${i} differs`));
    } finally {
      lib.setDecodeThreads(undefined);
    }
  }
});

await test('a plane never written (sparse files) reads as zero, also where the planes of a tile are decoded together', async () => {
  const read = async (threads) => {
    const tiff = await openFixture('planar_sparse_u16.tif');
    lib.setDecodeThreads(threads);
    try {
      const page = tiff.pages[0];
      const image = page.images[0];
      // Averaged (the planes of each tile summed on a thread, but for that one), then at full size.
      const region = await lib.readRegion(page, image, [0, 0, 256, 192], 32, 24);
      const tile = await lib.readRegion(page, image, [64, 64, 128, 128], 64, 64);
      return { region: region.data, tile: tile.data };
    } finally {
      lib.setDecodeThreads(undefined);
      await tiff.close();
    }
  };
  const summing = {
    async decode(task, here) {
      const data = await here();
      return { data, sums: task.sums && lib.sumBlock(structuredClone(task.sums), data) };
    },
  };
  const here = await read(undefined);
  const elsewhere = await read(summing);
  assert.ok(here.tile[1].every((v) => v === 0), 'the plane never written is zero');
  assert.ok(here.tile[0].every((v) => v > 0) && here.tile[2].every((v) => v > 0), 'the other planes of the tile are as written');
  assert.deepEqual(elsewhere, here);
});

await test('blocks go to the decoder threads, and come back the same', async () => {
  for (const name of ['rgb8_tiled_lzw_pred.tif', 'jpeg2000_rgb.tif', 'overview_f32.tif', 'planar_f32_strips_nan.tif']) {
    const { FakeThread, started } = fakeThreads();
    assert.deepEqual(await readWithPool(name, FakeThread, 3), await readAll(name), name);
    assert.equal(started.length, 3, `${name}: threads started`);
    const blocks = started.map((t) => t.blocks);
    assert.ok(name === 'overview_f32.tif' ? blocks.every((n) => n > 0) : blocks.some((n) => n > 0), `${name}: blocks per thread ${blocks}`);
    // Views of a sixth of their size or less: the threads make the blocks' sums (JPEG 2000 is decoded small instead).
    if (name !== 'jpeg2000_rgb.tif') assert.ok(started.some((t) => t.summed > 0), `${name}: no block summed on a thread`);
    // Separate planes: those of a tile are decoded and summed together.
    if (name === 'planar_f32_strips_nan.tif') assert.ok(started.some((t) => t.summedTogether > 0), `${name}: no planes summed together`);
  }
  // Threads that take a while to start: blocks are decoded here meanwhile.
  const { FakeThread } = fakeThreads({ readyAfter: 20 });
  assert.deepEqual(await readWithPool('overview_f32.tif', FakeThread, 2), await readAll('overview_f32.tif'), 'slow to start');
});

await test('blocks of a thread that fails go to the others, or are decoded here', async () => {
  for (const failAfter of [0, 1, 3]) {
    const { FakeThread, started } = fakeThreads({ failAfter });
    assert.deepEqual(await readWithPool('overview_f32.tif', FakeThread, 2), await readAll('overview_f32.tif'), `failing after ${failAfter}`);
    assert.ok(started.length >= 2, 'threads started');
  }
});

await test('where workers cannot start workers, blocks are decoded here', async () => {
  const before = await readAll('rgb8_tiled_lzw_pred.tif');
  const pool = new lib.DecodePool(new Blob(['']), 2, async () => new ArrayBuffer(0));
  lib.setDecodeThreads(pool);
  try {
    assert.deepEqual(await readAll('rgb8_tiled_lzw_pred.tif'), before);
  } finally {
    lib.setDecodeThreads(undefined);
    pool.close();
  }
});

console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
