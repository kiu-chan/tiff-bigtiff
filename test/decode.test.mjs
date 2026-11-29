// Decoder tests: runs the worker's TIFF pipeline (src/webview/tiff.ts) under Node
// against the fixtures produced by test/make_fixtures.py.
//
//   python3 test/make_fixtures.py && npm test
//
// Set DUMP_PNG=1 to also write the rendered previews to test/out/ for inspection.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    contents: `export * from './src/webview/tiff.ts'; export { MessageSource } from './src/webview/messageSource.ts';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'error',
});
const lib = await import(pathToFileURL(bundle).href);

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

async function render(page, window, outWidth, outHeight, tone = 'minmax') {
  const { image, window: levelWindow } = lib.chooseLevel(page, window, outWidth);
  const region = await lib.readRegion(page, image, levelWindow, outWidth, outHeight);
  if (page.info.toneAdjustable) page.stats ??= lib.computeStats(page, region.data);
  return { rgba: lib.toRGBA(page, region.data, outWidth * outHeight, tone), image, width: outWidth, height: outHeight };
}

function renderFull(page, tone) {
  return render(page, [0, 0, page.info.width, page.info.height], page.info.width, page.info.height, tone);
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
    console.log(`  ✗ ${name}\n    ${error.stack.split('\n').slice(0, 3).join('\n    ')}`);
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
    assert.equal(page.info.toneAdjustable, true);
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
      assert.equal(page.info.fullRangeAvailable, false);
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
  'float16_le.tif',
  'float16_be.tif',
  'int8.tif',
  'lerc_f32.tif',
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
      const { min, max } = page.stats;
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

console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
