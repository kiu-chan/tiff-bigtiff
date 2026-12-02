// Browser tests: the webview (dist/webview) in headless Chrome, with a stand-in
// for the extension host. They cover what Node cannot run: the browser's JPEG
// and WebP decoders, the content security policy, and the webview's own logic.
//
//   npm run build && python3 test/make_fixtures.py && node test/browser/run.mjs
//
// Chrome or Chromium is looked up in the usual places; set CHROME to use another.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { findChrome, launch } from './cdp.mjs';
import { startServer } from './server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixtures = join(root, 'test', 'fixtures');
for (const [path, hint] of [
  [join(fixtures, 'ycbcr_jpeg_tiled.tif'), 'python3 test/make_fixtures.py'],
  [join(root, 'dist', 'webview', 'main.js'), 'npm run build'],
]) {
  if (!existsSync(path)) {
    console.error(`Missing ${path}. Run: ${hint}`);
    process.exit(1);
  }
}
const chrome = findChrome();
if (!chrome) {
  console.error('Chrome not found: set CHROME to the path of Chrome or Chromium.');
  process.exit(1);
}

// The colour maps, to know what colours to expect.
const colormapsModule = await esbuild.build({ entryPoints: [join(root, 'src', 'shared', 'colormaps.ts')], bundle: true, format: 'esm', write: false });
const { colormapLut } = await import(`data:text/javascript;base64,${Buffer.from(colormapsModule.outputFiles[0].text).toString('base64')}`);

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await launch(chrome);
// Four cores, wherever the tests run: the viewer decodes on three threads besides its worker.
await browser.send('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: 4 });
const fixture = (name) => join(fixtures, name);

/** The viewer shows the page and has nothing left to load. */
const settled = `(() => {
  const size = document.getElementById('statusSize').textContent;
  return size !== '' && document.getElementById('statusProgress').textContent === '' && document.getElementById('progress').hidden;
})()`;

/** Opens a file in a new viewer; its saved state (see host.js) is dropped unless `keepState`. */
async function open(name, query = '', { keepState = false } = {}) {
  if (!keepState) {
    await browser.evaluate('try { sessionStorage.clear(); } catch {}');
  }
  browser.logs.length = 0;
  await browser.goto(`${base}/?file=${encodeURIComponent(fixture(name))}${query}`);
}

/** Waits until the viewer has stayed settled for a while (tile requests are debounced). */
async function stable() {
  for (let i = 0; i < 3; i++) {
    await browser.waitFor(`${settled} || !document.getElementById('message').hidden`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const message = () => browser.evaluate(`document.getElementById('message').hidden ? '' : document.getElementById('message').textContent`);

/** Number of sampled canvas pixels that are not transparent. */
const drawn = () =>
  browser.evaluate(`(() => {
    const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 0) n++;
    return n;
  })()`);

/** Pixel readout with the pointer at the centre of the stage: { pos, values }. */
async function readout() {
  const [pos, text] = await browser.evaluate(`(async () => {
    const stage = document.getElementById('stage');
    const value = document.getElementById('statusValue');
    // From outside the image, so that the pixel is read even if the pointer was on it.
    stage.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1 }));
    value.textContent = '';
    const r = stage.getBoundingClientRect();
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, pointerId: 1 }));
    for (let i = 0; i < 200 && !value.textContent; i++) await new Promise((r) => setTimeout(r, 25));
    return [document.getElementById('statusPos').textContent, value.textContent];
  })()`);
  // "R 255  G 0  B 0" or "Value: 28": the last word of each part is the number.
  return { pos, values: text.split(/\s{2,}/).map((part) => Number(part.trim().split(/\s+/).pop())) };
}

/** The canvas pixel at the centre of the stage, where readout() points: [r, g, b, a]. */
const centre = () =>
  browser.evaluate(`(() => {
    const s = document.getElementById('stage');
    const x = Math.floor((s.clientWidth / 2) * devicePixelRatio);
    const y = Math.floor((s.clientHeight / 2) * devicePixelRatio);
    return Array.from(document.getElementById('canvas').getContext('2d').getImageData(x, y, 1, 1).data);
  })()`);

/** Chooses an option of a select, or types into an input, as the user would. */
const choose = (id, value) =>
  browser.evaluate(`(() => {
    const element = document.getElementById(${JSON.stringify(id)});
    element.value = ${JSON.stringify(String(value))};
    element.dispatchEvent(new Event('change'));
  })()`);

const text = (id) => browser.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
const isHidden = (id) => browser.evaluate(`document.getElementById(${JSON.stringify(id)}).hidden`);

/** A digest of the canvas pixels. */
const canvasDigest = () =>
  browser.evaluate(`(() => {
    const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i++) h = Math.imul(h ^ d[i], 16777619);
    return h >>> 0;
  })()`);

/** Waits for the page to have `count` workers (its decoder, and decoder threads); returns how many it has. */
async function workersBecome(count) {
  for (let i = 0; i < 100 && browser.workers() !== count; i++) await new Promise((r) => setTimeout(r, 50));
  return browser.workers();
}

/** "x 40, y 32" -> [40, 32] */
const position = (pos) => pos.match(/\d+/g).map(Number);

/** Whether `rgb` is the colour of `map` for t (0 to 1) give or take one step of the map. */
function isMapColour(rgb, map, t) {
  const lut = colormapLut(map);
  const j = Math.round(t * 255);
  return [j - 1, j, j + 1].some((i) => i >= 0 && i < 256 && [0, 1, 2].every((c) => Math.abs(lut[i * 3 + c] - rgb[c]) <= 1));
}

function assertClose(actual, expected, tolerance, what) {
  assert.equal(actual.length, expected.length, `${what}: ${actual} vs ${expected}`);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= tolerance, `${what}: got ${actual}, want ${expected} ± ${tolerance}`));
}

function assertNoLogs() {
  assert.equal(browser.logs.length, 0, `errors or warnings in the console:\n      ${browser.logs.join('\n      ')}`);
}

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    // An assertion's whole message (a deep-equal diff spans many lines), or the start of the stack.
    const detail = error instanceof assert.AssertionError ? error.message.split('\n').slice(0, 40) : String(error.stack ?? error).split('\n').slice(0, 3);
    console.log(`  ✗ ${name}\n    ${detail.join('\n    ')}`);
  }
}

console.log('Formats (value at the centre)');
// Expected values: where they are the same around the centre, or as a function of the pixel read.
const f32e = (x, y) => [x * 0.5 + y * 0.25];
for (const [name, expected, tolerance = 0] of [
  // Decoded by the browser: native JPEG (strips; tiles, reduced size when zoomed out), WebP.
  ['ycbcr_jpeg.tif', [255, 0, 0], 4],
  ['ycbcr_jpeg_tiled.tif', [127.5, 127.5, 128], 6],
  ['webp_rgb.tif', [255, 0, 0], 12],
  // WebAssembly decoders, which the content security policy must allow.
  ['lerc_f32.tif', f32e],
  ['float32_nan_zstd_pred.tif', (x, y) => [Math.fround(Math.fround(Math.sin(x / 30)) * Math.fround(Math.cos(y / 25)))], 1e-5],
  ['gray12_be.tif', (x) => [Math.floor((x * 4095) / 79)]],
  ['pyramid_bigtiff.tif', [0, 0, 0]],
  ['subifd_pyramid.tif', [0]],
  ['uncompressed_u16.tif', [44800]],
  ['nodata_f32_short.tif', f32e],
  // JPEG 2000: OpenJPEG's WebAssembly, fetched by the worker.
  ['jpeg2000_rgb.tif', [255, 0, 0]],
  ['aperio_33003.tif', [255, 0, 0], 1],
  // JPEG XL: 8 bits decoded by the browser, 16 bits by libjxl's WebAssembly.
  ['jpegxl_rgb.tif', [255, 0, 0]],
  ['jpegxl_rgb_lossy.tif', [255, 0, 0], 8],
  ['jpegxl_gray8_strips.tif', [255]],
  ['jpegxl_gray16.tif', (x, y) => [y * 12 + 3000]],
  ['jpegxl_planar16.tif', [65535, 1, 2]],
  // LZMA: decoded by the extension, on the decoder threads.
  ['lzma_rgb.tif', [255, 0, 0]],
  ['lzma_libtiff16.tif', (x, y) => [y * 12 + 3000]],
  ['lzma_gray16_pred.tif', (x, y) => [y * 12 + 3000]],
]) {
  await test(name, async () => {
    await open(name);
    await stable();
    assert.equal(await message(), '');
    assert.ok((await drawn()) > 0, 'nothing drawn');
    const { pos, values } = await readout();
    assertClose(values, typeof expected === 'function' ? expected(...position(pos)) : expected, tolerance, `readout at ${pos}`);
    assertNoLogs();
  });
}

// Whether this Chrome decodes JPEG XL itself (the 1 × 1 image the viewer tries it with):
// 8-bit JPEG XL is then decoded by the browser, otherwise by libjxl.
const jxlProbe = [255, 10, 0, 16, 16, 20, 55, 2, 8, 4, 1, 0, 36, 0, 75, 24, 139, 21, 194, 73, 228, 0, 0];
const nativeJxl = await browser.evaluate(
  `createImageBitmap(new Blob([new Uint8Array(${JSON.stringify(jxlProbe)})], { type: 'image/jxl' })).then((b) => b.width === 1, () => false)`,
);
await test(`8-bit JPEG XL, decoded by ${nativeJxl ? 'the browser itself' : 'libjxl (this browser does not decode it)'}: every pixel as stored`, async () => {
  const canvasPixels = () =>
    browser.evaluate(`(() => {
      const c = document.getElementById('canvas');
      return Array.from(c.getContext('2d').getImageData(0, 0, c.width, c.height).data).join(',');
    })()`);
  await open('rgb8_tiled_lzw_pred.tif');
  await stable();
  const expected = await canvasPixels();
  await open('jpegxl_rgb.tif');
  await stable();
  assert.ok((await canvasPixels()) === expected, 'the canvas differs from the image decoded from LZW');
  assertNoLogs();
});

await test('JPEG XL that cannot be shown is said so', async () => {
  await open('jpegxl_float32.tif');
  await stable();
  assert.match(await message(), /JPEG XL with floating point samples is not supported\./);
});

await test('an Aperio slide: its pyramid, and its other images as pages', async () => {
  await open('aperio_slide.svs');
  await stable();
  assert.equal(await message(), '');
  const options = await browser.evaluate(`Array.from(document.getElementById('page').options, (o) => o.textContent)`);
  assert.deepEqual(options, ['1 / 4  (2048 × 1536)', '2 / 4 Thumbnail  (512 × 384)', '3 / 4 Label  (300 × 200)', '4 / 4 Macro  (600 × 200)']);
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [((Math.floor(x / 64) + Math.floor(y / 64)) % 2) * 200 + 20, Math.floor(x / 8), Math.floor(y / 6)]);
  assert.ok((await drawn()) > 0, 'nothing drawn');
  assertNoLogs();
});

console.log('Viewer');
await test('a file replaced while loading shows the new file', async () => {
  // Every answer to the first worker is held back; the file changes; those
  // answers arrive after the reload, before the new worker's first one.
  const other = fixture('rgb8_tiled_lzw_pred.tif');
  await open('pyramid_bigtiff.tif', '&hold=1');
  await browser.waitFor('window.__host.held.length >= 1');
  const size = Number(await (await fetch(`${base}/size?path=${encodeURIComponent(other)}`)).text());
  await browser.evaluate(`(() => {
    const h = window.__host;
    h.setFile(${JSON.stringify(other)}, ${size});
    h.hold = (e) => e.session === 0 || (e.session === 1 && e.n === 1);
    h.reload();
  })()`);
  await browser.waitFor('window.__host.held.some((e) => e.session === 1)');
  await browser.evaluate(`(async () => {
    const h = window.__host;
    await h.release((e) => e.session === 0);
    h.hold = null;
    await h.release(() => true);
  })()`);
  await stable();
  assert.equal(await message(), '');
  assert.equal(await browser.evaluate(`document.getElementById('statusSize').textContent`), '400 × 300');
  assertClose((await readout()).values, [255, 0, 0], 0, 'readout');
  assertNoLogs();
});

await test('a hidden viewer does no work, and draws again when shown', async () => {
  await open('pyramid_bigtiff.tif');
  await stable();
  // Hidden, then the file changes: it is opened again, but no tiles are read.
  await browser.evaluate('window.__host.setVisible(false); window.__host.reload()');
  await new Promise((r) => setTimeout(r, 700));
  const whileHidden = await browser.evaluate('window.__host.requests');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await browser.evaluate('window.__host.requests'), whileHidden, 'reads while hidden');
  await browser.evaluate('window.__host.setVisible(true)');
  await stable();
  assert.ok((await browser.evaluate('window.__host.requests')) > whileHidden, 'no reads when shown again');
  assert.ok((await drawn()) > 0, 'nothing drawn');
  assertClose((await readout()).values, [0, 0, 0], 0, 'readout');
  assertNoLogs();
});

await test('the page, contrast, info panel and view are restored', async () => {
  await open('uncompressed_u16.tif');
  await stable();
  await browser.evaluate(`(() => {
    const tone = document.getElementById('tone');
    tone.value = 'percentile';
    tone.dispatchEvent(new Event('change'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }));
    const stage = document.getElementById('stage');
    const r = stage.getBoundingClientRect();
    for (let i = 0; i < 2; i++) {
      stage.dispatchEvent(new WheelEvent('wheel', { clientX: r.left + r.width / 3, clientY: r.top + r.height / 3, deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
    }
  })()`);
  await stable();
  const before = { zoom: await browser.evaluate(`document.getElementById('zoomLabel').textContent`), at: (await readout()).pos };
  await new Promise((r) => setTimeout(r, 500)); // the state is saved shortly after a change
  // VS Code recreates the webview, with the state it saved.
  await open('uncompressed_u16.tif', '', { keepState: true });
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('zoomLabel').textContent`), before.zoom);
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'percentile');
  assert.equal(await browser.evaluate(`document.getElementById('info').hidden`), false);
  assert.equal((await readout()).pos, before.at, 'the same pixel should be at the centre');
  assertNoLogs();
});

await test('the bands, colour map, range and histogram are restored', async () => {
  await open('multiband_u16.tif');
  await stable();
  await choose('bands', 'b2');
  await choose('colormap', 'inferno');
  await browser.evaluate(`document.getElementById('histToggle').click()`);
  await stable();
  await choose('rangeMin', 100);
  await choose('rangeMax', 9000);
  await stable();
  const before = await centre();
  await new Promise((r) => setTimeout(r, 500)); // the state is saved shortly after a change
  await open('multiband_u16.tif', '', { keepState: true });
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'b2');
  assert.equal(await browser.evaluate(`document.getElementById('colormap').value`), 'inferno');
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'custom');
  assert.equal(await browser.evaluate(`document.getElementById('rangeMax').value`), '9000');
  assert.equal(await isHidden('adjust'), false);
  assert.deepEqual(await centre(), before);
  assertNoLogs();
});

await test('the readout names the pixel drawn under the pointer, in any window and at any position', async () => {
  // Red = x, green = y (modulo 256). A window of odd size centres an image half a
  // pixel off, and zooming about a point leaves it anywhere; at 100% or 200% every
  // screen pixel shows a single image pixel, which the readout must name.
  const mismatches = `(() => {
    const stage = document.getElementById('stage');
    const r = stage.getBoundingClientRect();
    const g = document.getElementById('canvas').getContext('2d');
    const bad = [];
    // Positions inside screen pixels (not on their edges, which would leave it to rounding which one is meant).
    const at = (size, f, k) => (Math.floor(size * f * devicePixelRatio) + [0.25, 0.5, 0.75][k % 3]) / devicePixelRatio;
    for (let i = 0; i < 15; i++) {
      for (let j = 0; j < 15; j++) {
        const cx = at(r.width, 0.3 + (0.4 * i) / 14, i);
        const cy = at(r.height, 0.3 + (0.4 * j) / 14, j + 1);
        stage.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + cx, clientY: r.top + cy, bubbles: true, pointerId: 1 }));
        const pos = document.getElementById('statusPos').textContent.match(/\\d+/g)?.map(Number);
        const d = g.getImageData(Math.floor(cx * devicePixelRatio), Math.floor(cy * devicePixelRatio), 1, 1).data;
        if (pos && d[3] === 255 && (d[0] !== pos[0] % 256 || d[1] !== pos[1] % 256)) bad.push({ at: [cx, cy], readout: pos, drawn: [d[0], d[1]] });
      }
    }
    return bad.slice(0, 3);
  })()`;
  const zoom = () => text('zoomLabel');
  const doubleClick = (fx, fy) =>
    browser.evaluate(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect();
      document.getElementById('stage').dispatchEvent(new MouseEvent('dblclick', { clientX: r.left + r.width * ${fx}, clientY: r.top + r.height * ${fy}, bubbles: true }));
    })()`);
  const check = async (expectedZoom, what) => {
    await stable();
    assert.equal(await zoom(), expectedZoom, what);
    assert.deepEqual(await browser.evaluate(mismatches), [], what);
  };
  try {
    for (const [width, height, dpr] of [[1000, 650, 1], [1001, 651, 1], [1001, 651, 2]]) {
      await browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
      const where = `${width} × ${height} at ${dpr}x`;
      // A small image: centred at 100%, then at 200%.
      await open('xy_rgb.tif');
      await check('100%', `${where}, small image fitted`);
      await doubleClick(0.45, 0.55);
      await check('200%', `${where}, small image at 200%`);
      // A large image at 100%: about the centre, then about a point.
      await open('xy_rgb_large.tif');
      await stable();
      await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }))`);
      await check('100%', `${where}, large image at 100%`);
      await open('xy_rgb_large.tif');
      await stable();
      await doubleClick(0.3137, 0.6071);
      await check('100%', `${where}, large image at 100% about a point`);
    }
  } finally {
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 650, deviceScaleFactor: 1, mobile: false });
  }
  assertNoLogs();
});

await test('compressed tiles are decoded on several threads, the same as on one', async () => {
  for (const name of [
    'rgb8_tiled_lzw_pred.tif',
    'overview_f32.tif',
    'float32_nan_zstd_pred.tif',
    'lerc_f32.tif',
    'bilevel_g4.tif',
    'ycbcr_jpeg_tiled.tif',
    'webp_rgb.tif',
    'jpeg2000_rgb.tif',
    'aperio_33003.tif',
    // Separate planes: those of a tile are decoded and summed on one thread.
    'planar_rgb8_lzw_large.tif',
  ]) {
    const shown = [];
    for (const parallelDecoding of [true, false]) {
      await open(name, `&settings=${encodeURIComponent(JSON.stringify({ parallelDecoding }))}`);
      await stable();
      assert.equal(await message(), '', name);
      assert.equal(await workersBecome(parallelDecoding ? 4 : 1), parallelDecoding ? 4 : 1, `${name}: the decoder, and its threads if on`);
      shown.push(await canvasDigest());
    }
    assert.equal(shown[0], shown[1], `${name} looks different when decoded on several threads`);
  }
  assertNoLogs();
});

await test('decoding on several cores can be turned off and on while a file is open', async () => {
  const key = (key) => browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`);
  await open('aperio_slide.svs');
  await stable();
  assert.equal(await workersBecome(4), 4, 'three threads');
  // Once the canvas has been read back a few times, Chrome draws it otherwise (a step
  // apart at some edges): read here, before the images compared are drawn.
  await canvasDigest();
  await canvasDigest();
  await browser.evaluate('window.__host.setSettings({ parallelDecoding: false })');
  assert.equal(await workersBecome(1), 1, 'the threads stop at once');
  // The file changes: the page is read again, by the worker alone.
  await browser.evaluate('window.__host.reload()');
  await stable();
  assert.equal(await workersBecome(1), 1, 'no threads while off');
  const image = await canvasDigest();
  // On again: the next page to decode starts threads.
  await browser.evaluate('window.__host.setSettings({ parallelDecoding: true })');
  await key(']');
  await stable();
  assert.equal(await workersBecome(4), 4, 'threads again');
  await key('[');
  await stable();
  assert.equal(await canvasDigest(), image, 'the first page again');
  // Reloaded again: the new worker decodes on threads of its own, and the old one's are gone.
  await browser.evaluate('window.__host.reload()');
  await stable();
  assert.equal(await workersBecome(4), 4, 'after a reload');
  assert.equal(await canvasDigest(), image, 'decoded on threads, the same as by the worker alone');
  assertNoLogs();
});

console.log('Display');
const bandValue = (k, x, y) => x * (k + 1) * 100 + y * 7;
const bandMax = (k) => bandValue(k, 79, 63);

await test('bands, colour maps and a custom range', async () => {
  await open('multiband_u16.tif');
  await stable();
  assert.equal(await isHidden('bandsGroup'), false, 'a multi-band image has a band selector');
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [0, 1, 2, 3, 4].map((k) => bandValue(k, x, y)));

  await choose('bands', 'b3');
  await stable();
  const grey = Math.round((bandValue(3, x, y) * 255) / bandMax(3));
  assertClose((await centre()).slice(0, 3), [grey, grey, grey], 1, 'band 4 in grey');

  await choose('colormap', 'viridis');
  await stable();
  assert.ok(isMapColour(await centre(), 'viridis', bandValue(3, x, y) / bandMax(3)), `viridis: ${await centre()}`);

  await choose('bands', 'composite');
  await stable();
  assert.equal(await isHidden('bandR'), false, 'a composite shows a band for each colour');
  assert.equal(await isHidden('colormapGroup'), true, 'a composite has no colour map');
  const expected = [0, 1, 2].map((k) => Math.round((bandValue(k, x, y) * 255) / bandMax(k)));
  assertClose((await centre()).slice(0, 3), expected, 1, 'composite of bands 1, 2, 3');
  await choose('bandR', '4');
  await stable();
  assertClose((await centre()).slice(0, 3), [Math.round((bandValue(4, x, y) * 255) / bandMax(4)), expected[1], expected[2]], 1, 'red from band 5');

  // A single band again, and its histogram: the range shown can be typed in, dragged, and reset.
  await choose('bands', 'b3');
  await choose('colormap', 'grey');
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))`);
  await stable();
  assert.equal(await isHidden('adjust'), false, 'H opens the histogram');
  await browser.waitFor(`document.getElementById('statsList').children.length > 0`);
  const table = await browser.evaluate(`Array.from(document.getElementById('statsList').rows, (r) => Array.from(r.cells, (c) => c.textContent))`);
  assert.deepEqual(table, [['', 'Band 4'], ['Min', '0'], ['Max', '32041'], ['2%', '666'], ['98%', '31368']]);
  const v = bandValue(3, x, y);
  await choose('rangeMin', 0);
  await choose('rangeMax', Math.round(v / 2));
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'custom');
  assert.deepEqual((await centre()).slice(0, 3), [255, 255, 255], 'above the range: white');
  await choose('rangeMin', v * 2);
  await choose('rangeMax', v * 3);
  await stable();
  assert.deepEqual((await centre()).slice(0, 3), [0, 0, 0], 'below the range: black');
  await browser.evaluate(`document.getElementById('rangeAuto').click()`);
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'minmax');
  assertClose((await centre()).slice(0, 3), [grey, grey, grey], 1, 'back to the automatic range');
  // Drag across the middle half of the histogram (its axis is the band's range, 0 to 32041).
  await browser.evaluate(`(() => {
    const c = document.getElementById('histogram');
    const r = c.getBoundingClientRect();
    const at = (type, f) => c.dispatchEvent(new PointerEvent(type, { clientX: r.left + r.width * f, clientY: r.top + r.height / 2, pointerId: 1, button: 0, bubbles: true }));
    at('pointerdown', 0.25);
    at('pointermove', 0.5);
    at('pointermove', 0.75);
    at('pointerup', 0.75);
  })()`);
  await stable();
  const range = [Number(await browser.evaluate(`document.getElementById('rangeMin').value`)), Number(await browser.evaluate(`document.getElementById('rangeMax').value`))];
  assertClose(range, [0.25 * bandMax(3), 0.75 * bandMax(3)], bandMax(3) / 100, 'dragged range');
  assertNoLogs();
});

await test('channels: each in its colour, shown or hidden, with a range of its own', async () => {
  await open('multiband_u16.tif');
  await stable();
  const [x, y] = position((await readout()).pos);
  // Where each band's value is in its range (min-max), out of 255.
  const t = (k) => (bandValue(k, x, y) * 255) / bandMax(k);
  const rows = () =>
    browser.evaluate(`Array.from(document.querySelectorAll('#channels .channel'), (row) => [
      row.querySelector('.channel-name').textContent,
      row.querySelector('input').checked,
      row.querySelector('.swatch').dataset.colour,
      row.classList.contains('selected'),
    ])`);
  const row = (i) => `document.querySelectorAll('#channels .channel')[${i}]`;
  const pickerOpen = () => browser.evaluate(`document.getElementById('colourPicker').matches(':popover-open')`);

  await choose('bands', 'channels');
  await stable();
  assert.equal(await isHidden('adjust'), false, 'the panel lists the channels');
  assert.equal(await text('histToggle'), 'Channels');
  assert.equal(await isHidden('colormapGroup'), true);
  assert.equal(await browser.evaluate(`document.querySelector('#tone option[value="custom"]').hidden`), true, 'a custom range is each channel\'s own');
  assert.deepEqual(await rows(), [
    ['Channel 1', true, '#0000ff', true],
    ['Channel 2', true, '#00ff00', false],
    ['Channel 3', true, '#ff0000', false],
    ['Channel 4', true, '#ff00ff', false],
    ['Channel 5', true, '#00ffff', false],
  ]);
  // Channels 4 and 5 hidden: bands 1 to 3 in blue, green and red.
  await browser.evaluate(`${row(3)}.querySelector('input').click()`);
  await browser.evaluate(`${row(4)}.querySelector('input').click()`);
  await stable();
  assertClose((await centre()).slice(0, 3), [t(2), t(1), t(0)], 1, 'channels 1 to 3');
  // The colour picker of channel 1: its colour marked; Escape closes it, back to the swatch.
  await browser.evaluate(`${row(0)}.querySelector('.swatch').click()`);
  assert.equal(await pickerOpen(), true);
  assert.equal(await browser.evaluate(`document.activeElement.dataset.colour + ' ' + document.activeElement.getAttribute('aria-pressed')`), '#0000ff true');
  await browser.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  assert.equal(await pickerOpen(), false);
  assert.equal(await browser.evaluate(`document.activeElement === ${row(0)}.querySelector('.swatch')`), true);
  // A colour typed: channel 3 in #f00 (as it was), then channel 1 in white, from the palette: it adds to each component.
  await browser.evaluate(`${row(2)}.querySelector('.swatch').click()`);
  await choose('colourHex', 'nonsense');
  assert.equal(await browser.evaluate(`document.getElementById('colourHex').getAttribute('aria-invalid')`), 'true');
  await choose('colourHex', '#f00');
  assert.equal(await pickerOpen(), false);
  await browser.evaluate(`${row(0)}.querySelector('.swatch').click()`);
  await browser.evaluate(`document.querySelector('#colourSwatches [data-colour="#ffffff"]').click()`);
  assert.equal(await pickerOpen(), false);
  await stable();
  const white = [t(2) + t(0), t(1) + t(0), t(0)].map((v) => Math.min(255, v));
  assertClose((await centre()).slice(0, 3), white, 1, 'channel 1 in white');

  // Channel 2's histogram, and a range of its own: above it, its whole colour.
  await browser.evaluate(`${row(1)}.querySelector('.channel-name').click()`);
  await browser.waitFor(`document.getElementById('histogramTitle').textContent === 'Histogram: Channel 2' && document.getElementById('statsList').children.length > 0`);
  assert.equal(await browser.evaluate(`document.getElementById('statsList').rows[0].cells[1].textContent`), 'Channel 2');
  assert.equal(await browser.evaluate(`document.getElementById('rangeMax').value`), String(bandMax(1)));
  assert.equal(await browser.evaluate(`document.getElementById('rangeAuto').disabled`), true);
  await choose('rangeMin', 0);
  await choose('rangeMax', Math.round(bandValue(1, x, y) / 2));
  await stable();
  const custom = [white[0], 255, white[2]];
  assertClose((await centre()).slice(0, 3), custom, 1, 'channel 2 above its range');
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'minmax', 'the others keep the contrast mode');

  // Restored with the webview.
  await new Promise((r) => setTimeout(r, 500)); // the state is saved shortly after a change
  await open('multiband_u16.tif', '', { keepState: true });
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'channels');
  assert.deepEqual(await rows(), [
    ['Channel 1', true, '#ffffff', false],
    ['Channel 2', true, '#00ff00', true],
    ['Channel 3', true, '#ff0000', false],
    ['Channel 4', false, '#ff00ff', false],
    ['Channel 5', false, '#00ffff', false],
  ]);
  assert.equal(await browser.evaluate(`document.getElementById('rangeMax').value`), String(Math.round(bandValue(1, x, y) / 2)));
  assertClose((await centre()).slice(0, 3), custom, 1, 'restored');

  // Auto: back to the contrast mode.
  await browser.evaluate(`document.getElementById('rangeAuto').click()`);
  await stable();
  assertClose((await centre()).slice(0, 3), white, 1, 'channel 2 back to min-max');
  // One band again: its histogram, no channels.
  await choose('bands', 'b0');
  await stable();
  assert.equal(await text('histToggle'), 'Histogram');
  assert.equal(await isHidden('channelsSection'), true);
  assert.equal(await text('histogramTitle'), 'Histogram');
  assertNoLogs();
});

await test('OME-TIFF: series, Z and T, channels in their colours, a scale bar and positions in µm', async () => {
  await open('ome_czt.ome.tif');
  await stable();
  const key = (k, shiftKey = false) => browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', shiftKey: ${shiftKey}, bubbles: true }))`);
  // The value of channel c at (x, y) of plane (z, t), and where it is in the range of channel c in plane (0, 0).
  const v = (t, z, c, x, y) => 10000 * t + 1000 * z + 100 * c + ((x + 2 * y) % 100);
  assert.equal(await isHidden('pageGroup'), true, 'series, not pages');
  assert.deepEqual(await browser.evaluate(`Array.from(document.getElementById('series').options, (o) => o.textContent)`), [
    'Cells (48 × 40, 3 channels, 4 Z, 2 T)',
    'Overview (40 × 30)',
  ]);
  assert.deepEqual([await isHidden('zGroup'), await isHidden('tGroup')], [false, false]);
  assert.equal(await text('zLabel'), '1 / 4, 0 µm');
  assert.equal(await text('tLabel'), '1 / 2');
  // Channels by default, in the colours and with the names the file gives.
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'channels');
  assert.equal(await text('histToggle'), 'Channels');
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [0, 1, 2].map((c) => v(0, 0, c, x, y)));
  assert.match(await text('statusValue'), /^DAPI \d+ {2}GFP \d+ {2}RFP \d+$/);
  assert.equal(await text('statusGeo'), `${(x + 0.5) * 0.5}, ${(y + 0.5) * 0.5} µm`);
  // Blue, green and red, each at the same place in its range: grey.
  const grey = (((x + 2 * y) % 100) * 255) / 99;
  assertClose((await centre()).slice(0, 3), [grey, grey, grey], 1, 'channels of plane (0, 0)');
  // A scale bar: a round length, as long as it should be at this zoom.
  assert.equal(await isHidden('scaleBar'), false);
  const [label, width, zoom] = await browser.evaluate(
    `[document.getElementById('scaleBarLabel').textContent, document.getElementById('scaleBarLine').getBoundingClientRect().width, parseFloat(document.getElementById('zoomLabel').textContent) / 100]`,
  );
  assert.match(label, /^[125]0* µm$/);
  assertClose([width], [(parseFloat(label) / 0.5) * zoom], 1, `scale bar of ${label}`);

  // Z with the slider, then with the keys; T with Shift.
  await browser.evaluate(`(() => { const s = document.getElementById('zSlider'); s.value = '2'; s.dispatchEvent(new Event('input')); })()`);
  await stable();
  assert.equal(await text('zLabel'), '3 / 4, 4 µm');
  assert.deepEqual((await readout()).values, [0, 1, 2].map((c) => v(0, 2, c, x, y)));
  await key('PageDown');
  await key('PageDown', true);
  await stable();
  assert.deepEqual([await text('zLabel'), await text('tLabel')], ['4 / 4, 6 µm', '2 / 2']);
  assert.deepEqual((await readout()).values, [0, 1, 2].map((c) => v(1, 3, c, x, y)));
  // The contrast of the series stays that of its first plane shown: these values are far above it.
  assert.deepEqual((await centre()).slice(0, 3), [255, 255, 255]);
  await browser.evaluate(`document.getElementById('infoToggle').click()`);
  const rows = await browser.evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('#info dt'), (dt) => [dt.textContent, dt.nextElementSibling.textContent]))`);
  assert.equal(rows.Series, '1 of 2: Cells');
  assert.equal(rows.Plane, 'Z 4, T 2');
  assert.equal(rows.Channels, 'DAPI, GFP, RFP');
  assert.equal(rows['Pixel size'], '0.5 µm × 0.5 µm');
  assert.equal(rows['Z step'], '2 µm');

  // Restored with the webview: the series, its plane and the view.
  await new Promise((r) => setTimeout(r, 500)); // the state is saved shortly after a change
  await open('ome_czt.ome.tif', '', { keepState: true });
  await stable();
  assert.deepEqual([await text('zLabel'), await text('tLabel')], ['4 / 4, 6 µm', '2 / 2']);

  // The other series: an RGB picture, without Z, T, channels or a pixel size.
  await choose('series', 's1');
  await stable();
  assert.equal(await text('statusSize'), '40 × 30');
  assert.deepEqual([await isHidden('zGroup'), await isHidden('tGroup'), await isHidden('scaleBar')], [true, true, true]);
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'natural');
  assertNoLogs();
});

await test('ImageJ: a hyperstack in its LUTs and display ranges, frames in seconds, calibrated values', async () => {
  await open('imagej_hyperstack.tif');
  await stable();
  const key = (k, shiftKey = false) => browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', shiftKey: ${shiftKey}, bubbles: true }))`);
  const v = (t, z, c, x, y) => 10000 * t + 1000 * z + 100 * c + ((x + 2 * y) % 100);
  // One series, without a name: neither pages nor series to choose.
  assert.deepEqual([await isHidden('pageGroup'), await isHidden('seriesGroup')], [true, true]);
  assert.deepEqual([await text('zLabel'), await text('tLabel')], ['1 / 4, 0 µm', '1 / 2, 0 s']);
  // A composite: channels, in the colours of their LUTs (blue, green, magenta), each in its display range.
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'channels');
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [0, 1, 2].map((c) => v(0, 0, c, x, y)));
  assert.match(await text('statusValue'), /^C1 \d+ {2}C2 \d+ {2}C3 \d+$/, 'channels without names, as ImageJ calls them');
  const m = (x + 2 * y) % 100;
  const [b, g, r] = [m / 4000, m / 4900, m / 5800].map((f) => f * 255);
  assertClose((await centre()).slice(0, 3), [r, g, Math.min(255, b + r)], 1, 'in the display ranges');
  // The panel shows channel 1's range, which Auto drops for the contrast mode.
  await browser.evaluate(`document.getElementById('histToggle').click()`);
  await browser.waitFor(`document.getElementById('statsList').children.length > 0`);
  assert.deepEqual(
    await browser.evaluate(`['rangeMin', 'rangeMax'].map((id) => document.getElementById(id).value).concat(document.getElementById('rangeAuto').disabled)`),
    ['0', '4000', false],
  );
  await browser.evaluate(`document.getElementById('rangeAuto').click()`);
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('rangeAuto').disabled`), true);
  assert.notEqual(await browser.evaluate(`document.getElementById('rangeMax').value`), '4000');
  assert.ok((await centre())[2] > Math.min(255, b + r) + 20, 'channel 1 brighter in its own min-max');

  // Frames 0.25 s apart.
  await key('PageDown', true);
  await stable();
  assert.deepEqual([await text('zLabel'), await text('tLabel')], ['1 / 4, 0 µm', '2 / 2, 0.25 s']);
  assert.deepEqual((await readout()).values, [0, 1, 2].map((c) => v(1, 0, c, x, y)));
  await browser.evaluate(`document.getElementById('infoToggle').click()`);
  const info = () =>
    browser.evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('#info dt'), (dt) => [dt.textContent, dt.nextElementSibling.textContent]))`);
  const rows = await info();
  assert.equal(rows.Series, undefined);
  assert.equal(rows.Size, '32 × 24, 3 channels, 4 Z, 2 T');
  assert.equal(rows.Plane, 'Z 1, T 2');
  assert.equal(rows['Dimension order'], 'XYCZT');
  assert.equal(rows['Pixel size'], '0.5 µm × 0.5 µm');
  assert.equal(rows['Z step'], '1.5 µm');
  assert.equal(rows['Time step'], '0.25 s');
  assert.equal(rows.Label, 'c0 z0 t1\nc1 z0 t1\nc2 z0 t1');
  assert.deepEqual([rows.Mode, rows.Objective, rows.Operator], ['composite', '63x', 'Test']);
  assert.match(rows['ImageJ info'], /^Written for the tests/);
  assert.ok((await browser.evaluate(`Array.from(document.querySelectorAll('#info h3'), (h) => h.textContent)`)).includes('ImageJ'));

  // Signed 16-bit values, stored unsigned and calibrated: read as what they are.
  await open('imagej_signed16.tif');
  await stable();
  const signed = await readout();
  const [sx, sy] = position(signed.pos);
  assert.equal(await text('statusValue'), `Value: ${100 * sx - 300 * sy} (stored ${100 * sx - 300 * sy + 32768})`);
  assert.equal(await text('statusGeo'), `${(sx + 0.5) * 0.25}, ${(sy + 0.5) * 0.25} µm`);
  assert.equal((await info())['Band 1'], 'Scale 1\nOffset -32768');
  assert.ok((await browser.evaluate(`Array.from(document.querySelectorAll('#info h3'), (h) => h.textContent)`)).includes('Values'));
  assertNoLogs();
});

await test('Philips TIFF: levels padded to whole tiles, tiles not written, label and macro pages, the slide in the info panel', async () => {
  await open('philips.tiff');
  await stable();
  assert.deepEqual(await browser.evaluate(`Array.from(document.getElementById('page').options, (o) => o.textContent)`), [
    '1 / 3  (1024 × 768)',
    '2 / 3 Macro  (200 × 100)',
    '3 / 3 Label  (120 × 80)',
  ]);
  assert.equal(await isHidden('scaleBar'), false);
  // What is drawn at a pixel of the page (in view, fitted), and the pixel the readout names there.
  const drawnAt = (px, py) =>
    browser.evaluate(`(() => {
      const stage = document.getElementById('stage');
      const r = stage.getBoundingClientRect();
      const scale = parseFloat(document.getElementById('zoomLabel').textContent) / 100;
      const cx = r.width / 2 + (${px} - 512) * scale;
      const cy = r.height / 2 + (${py} - 384) * scale;
      stage.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + cx, clientY: r.top + cy, bubbles: true, pointerId: 1 }));
      const d = document.getElementById('canvas').getContext('2d').getImageData(Math.floor(cx * devicePixelRatio), Math.floor(cy * devicePixelRatio), 1, 1).data;
      return { pos: document.getElementById('statusPos').textContent.match(/\\d+/g).map(Number), rgba: Array.from(d) };
    })()`);
  for (const [[px, py], colour] of [[[250, 175], [200, 30, 30]], [[700, 175], [30, 200, 30]], [[250, 525], [30, 30, 200]], [[750, 525], [220, 220, 30]]]) {
    const { pos, rgba } = await drawnAt(px, py);
    assert.ok(Math.abs(pos[0] - px) < 10 && Math.abs(pos[1] - py) < 10, `pointer at ${pos}, not ${px}, ${py}`);
    assertClose(rgba.slice(0, 3), colour, 16, `at ${px}, ${py}`);
  }
  // The tile not written: white.
  assert.deepEqual((await drawnAt(900, 100)).rgba, [255, 255, 255, 255]);
  await browser.evaluate(`document.getElementById('infoToggle').click()`);
  const info = () =>
    browser.evaluate(`({
      sections: Array.from(document.querySelectorAll('#info h3'), (h) => h.textContent),
      rows: Object.fromEntries(Array.from(document.querySelectorAll('#info dt'), (dt) => [dt.textContent, dt.nextElementSibling.textContent])),
    })`);
  const { sections, rows } = await info();
  assert.ok(sections.includes('Philips TIFF'), sections.join(', '));
  assert.equal(rows['Pixel size'], '0.25 µm × 0.25 µm');
  assert.deepEqual([rows.Barcode, rows.Acquired, rows.Scanner], ['TEST-1', '2026-01-02 03:04:05', 'PHILIPS']);
  assert.equal(rows['Pyramid levels'], '1024×768, 512×512, 256×256');
  // The label, from the XML.
  await choose('page', 2);
  await stable();
  assert.equal(await text('statusSize'), '120 × 80');
  assertClose((await centre()).slice(0, 3), [40, 160, 220], 8, 'the label');
  assert.ok(!(await info()).sections.includes('Philips TIFF'), 'the slide is described with its first page');
  assertNoLogs();
});

await test('Leica SCN: its regions and macro as series, a region of channels and focal planes, the slide in the info panel', async () => {
  await open('leica.scn');
  await stable();
  assert.equal(await isHidden('pageGroup'), true, 'series, not pages');
  assert.deepEqual(await browser.evaluate(`Array.from(document.getElementById('series').options, (o) => o.textContent)`), [
    'Region 1 (256 × 192)',
    'Region 2 (128 × 96, 2 channels, 2 Z)',
    'Macro (160 × 400)',
  ]);
  // Region 1, brightfield: as stored, 0.5 µm a pixel.
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [x, y, 77]);
  assert.equal(await text('statusGeo'), `${(x + 0.5) * 0.5}, ${(y + 0.5) * 0.5} µm`);
  await browser.evaluate(`document.getElementById('infoToggle').click()`);
  const info = () =>
    browser.evaluate(`({
      sections: Array.from(document.querySelectorAll('#info h3'), (h) => h.textContent),
      rows: Object.fromEntries(Array.from(document.querySelectorAll('#info dt'), (dt) => [dt.textContent, dt.nextElementSibling.textContent])),
    })`);
  const first = await info();
  assert.ok(first.sections.includes('Leica SCN'), first.sections.join(', '));
  assert.deepEqual(
    [first.rows.Series, first.rows.Objective, first.rows['Position on the slide'], first.rows.Barcode, first.rows.Slide],
    ['1 of 3: Region 1', '20×', '5.00 mm, 20.00 mm', 'SCN-42', 'Test slide'],
  );
  // Region 2: its channels in their colours, and its focal planes; 8-bit, but stretched as the default contrast says.
  await choose('series', 's1');
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('bands').value`), 'channels');
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'minmax');
  assert.equal(await text('zLabel'), '1 / 2, 0 µm');
  const second = await readout();
  const [fx, fy] = position(second.pos);
  assert.deepEqual(second.values, [(fx + fy) % 10, 10 + ((fx + fy) % 10)]);
  assert.match(await text('statusValue'), /^DAPI \d+ {2}FITC \d+$/);
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }))`);
  await stable();
  assert.equal(await text('zLabel'), '2 / 2, 1 µm');
  assert.deepEqual((await readout()).values, [100 + ((fx + fy) % 10), 110 + ((fx + fy) % 10)]);
  // The macro: the whole slide, 156.25 µm a pixel (in the unit of ten of them).
  await choose('series', 's2');
  await stable();
  assert.equal(await text('statusSize'), '160 × 400');
  assert.equal((await info()).rows['Pixel size'], '0.15625 mm × 0.15625 mm');
  assertNoLogs();
});

await test('the default colour map and contrast come from the settings', async () => {
  const settings = `&settings=${encodeURIComponent(JSON.stringify({ defaultColormap: 'magma', defaultContrast: 'full' }))}`;
  await open('multiband_u16.tif', settings);
  await stable();
  const [x, y] = position((await readout()).pos);
  // Full range of 16 bits, in magma.
  assert.ok(isMapColour(await centre(), 'magma', bandValue(0, x, y) / 65535), `magma: ${await centre()}`);
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'full');
  // Changed while open.
  await browser.evaluate(`window.__host.setSettings({ defaultColormap: 'grey', defaultContrast: 'minmax' })`);
  await stable();
  const grey = Math.round((bandValue(0, x, y) * 255) / bandMax(0));
  assertClose((await centre()).slice(0, 3), [grey, grey, grey], 1, 'grey, min-max');
  // 8-bit pictures are shown as they are, in grey.
  await open('geo_utm.tif', settings);
  await stable();
  const [gx, gy] = position((await readout()).pos);
  assert.deepEqual((await centre()).slice(0, 3), [gx + gy, gx + gy, gx + gy]);
  assertNoLogs();
});

await test('a large page without pyramid levels is shown from an overview, with its contrast', async () => {
  // 3000 x 1000, value x + y / 2, read once at 2048 x 683.
  await open('overview_f32.tif');
  await stable();
  assert.equal(await message(), '');
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  assert.deepEqual(values, [x + y * 0.5], 'the readout comes from the file itself');
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))`);
  await browser.waitFor(`document.getElementById('statsList').children.length > 0`);
  const [min, max] = await browser.evaluate(`[Number(document.getElementById('rangeMin').value), Number(document.getElementById('rangeMax').value)]`);
  assert.ok(min >= 0 && min < 2 && max > 3496 && max <= 3498.5, `range ${min} to ${max}`);
  const grey = Math.round(((x + y * 0.5 - min) * 255) / (max - min));
  assertClose((await centre()).slice(0, 3), [grey, grey, grey], 3, 'min-max stretch');
  assertNoLogs();
});

await test('map coordinates in the status bar and the info panel', async () => {
  await open('geo_utm.tif');
  await stable();
  const [x, y] = position((await readout()).pos);
  const geo = await text('statusGeo');
  assert.ok(geo.startsWith(`${630000 + x * 10 + 5}, ${4834000 - y * 10 - 5} m · `), geo);
  assert.match(geo, /^\d+, \d+ m · 43\.\d{6}° N, 79\.\d{6}° W$/);
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }))`);
  assert.match(await text('info'), /GeoreferencingCoordinate systemEPSG:32617, WGS 84 \/ UTM zone 17NPixel size10 × 10 m/);
  assertNoLogs();
});

await test('latitude and longitude in other projections, converted to WGS 84 or on their own datum', async () => {
  await open('geo_vn2000_tm3.tif');
  await stable();
  const [x, y] = position((await readout()).pos);
  const geo = await text('statusGeo');
  assert.ok(geo.startsWith(`${603000 + x * 10 + 5}, ${1192000 - y * 10 - 5} m · `), geo);
  assert.match(geo, /^\d+, \d+ m · 10\.\d{6}° N, 106\.\d{6}° E$/);
  const showInfo = () => browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }))`);
  await showInfo();
  const info = await text('info');
  assert.match(info, /Coordinate systemUser-definedPixel size10 × 10 mTop left corner603000, 1192000ProjectionTransverse MercatorCentre10\.\d{6}° N, 106\.\d{6}° E/);
  assert.match(info, /Latitude, longitudeWGS 84, converted from VN-2000 \(Helmert transformation, accurate to about 1 m\)/);

  await open('geo_nad27_utm.tif');
  await stable();
  await readout();
  assert.match(await text('statusGeo'), /^\d+, \d+ m · 44\.\d{6}° N, 93\.\d{6}° W \(NAD27\)$/);
  await showInfo();
  assert.match(await text('info'), /Centre44\.\d{6}° N, 93\.\d{6}° W \(NAD27\)Latitude, longitudeNAD27 \(no conversion to WGS 84 is known\)/);
  assertNoLogs();
});

await test('copy values and coordinates, and export the view', async () => {
  await open('geo_utm.tif');
  await stable();
  const { pos, values } = await readout();
  const [x, y] = position(pos);
  // Ctrl/Cmd+C: the values under the pointer.
  const copied = await browser.evaluate(`(() => {
    const data = new DataTransfer();
    document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData('text/plain');
  })()`);
  assert.equal(copied, String(values[0]));
  // The context menu's commands act on the pixel it was opened on.
  await browser.evaluate(`(() => {
    const r = document.getElementById('stage').getBoundingClientRect();
    document.getElementById('stage').dispatchEvent(new MouseEvent('contextmenu', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
  })()`);
  const run = (command) => browser.evaluate(`window.__host.command(${JSON.stringify(command)}).then((m) => ({ ...m, data: m.data && Array.from(m.data) }))`);
  assert.deepEqual(await run('copyValue'), { type: 'copy', text: String(x + y) });
  assert.deepEqual(await run('copyPosition'), { type: 'copy', text: `${x}, ${y}` });
  assert.deepEqual(await run('copyMapCoordinates'), { type: 'copy', text: `${630000 + x * 10 + 5}, ${4834000 - y * 10 - 5}` });
  assert.match((await run('copyLatLon')).text, /^43\.\d{6}, -79\.\d{6}$/);

  // Export: the whole image is in view at 100%, so the PNG is the image itself.
  const exported = await run('exportView');
  assert.equal(exported.type, 'export');
  assert.equal(exported.name, 'geo_utm.png');
  const png = Buffer.from(exported.data);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [80, 64]);
  const pixels = await browser.evaluate(`(async () => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(${JSON.stringify(exported.data)})], { type: 'image/png' }));
    const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    c.drawImage(bitmap, 0, 0);
    return [[0, 0], [79, 0], [${x}, ${y}], [79, 63]].map(([px, py]) => Array.from(c.getImageData(px, py, 1, 1).data));
  })()`);
  assert.deepEqual(pixels, [[0, 0, 0, 255], [79, 79, 79, 255], [x + y, x + y, x + y, 255], [142, 142, 142, 255]]);
  // The world file: pixel size, rotation, and the centre of the first pixel.
  assert.equal(exported.worldFile, ['10', '0', '0', '-10', '630005', '4833995'].join('\n'));
  assertNoLogs();
});

await test('GDAL metadata: values in what they measure, in the readout, the histogram, the range and copies', async () => {
  await open('gdal_scaled_elevation.tif');
  await stable();
  // Stored in centimetres above 100 m: 1000 + 10 x + y.
  const { pos } = await readout();
  const [x, y] = position(pos);
  const stored = 1000 + 10 * x + y;
  const metres = Number((stored * 0.01 + 100).toPrecision(6));
  assert.equal(await text('statusValue'), `Elevation: ${metres} m (stored ${stored})`);
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))`);
  await browser.waitFor(`document.getElementById('statsList').children.length > 0`);
  const table = await browser.evaluate(`Array.from(document.getElementById('statsList').rows, (r) => Array.from(r.cells, (c) => c.textContent))`);
  assert.deepEqual([table[0], table[1], table[4]], [['Min', '110'], ['Max', '141.89'], ['Unit', 'm']]);
  assert.equal(await browser.evaluate(`document.getElementById('rangeMin').value`), '110');
  // A range typed in metres: the centre is above it, then below it.
  await choose('rangeMin', metres - 2);
  await choose('rangeMax', metres - 1);
  await stable();
  assert.deepEqual((await centre()).slice(0, 3), [255, 255, 255], 'above the range: white');
  await choose('rangeMin', metres + 1);
  await choose('rangeMax', metres + 2);
  await stable();
  assert.deepEqual((await centre()).slice(0, 3), [0, 0, 0], 'below the range: black');
  assert.equal(await browser.evaluate(`document.getElementById('rangeMax').value`), String(metres + 2));
  // Copied: what the value measures.
  await browser.evaluate(`(() => {
    const r = document.getElementById('stage').getBoundingClientRect();
    document.getElementById('stage').dispatchEvent(new MouseEvent('contextmenu', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
  })()`);
  assert.deepEqual(await browser.evaluate(`window.__host.command('copyValue')`), { type: 'copy', text: String(metres) });
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }))`);
  const panel = await text('info');
  assert.match(panel, /Samples per pixel1 \(Elevation\)/);
  assert.match(panel, /GDAL metadataBand 1 \(Elevation\)Scale 0\.01\nOffset 100\nUnit m\nSOURCE: survey 2026AREA_OR_POINTAreaPROVENANCE: SURVEYFlight 7/);
  assertNoLogs();
});

await test('a masked image: what its mask masks is transparent, decoded at a reduced size too', async () => {
  await open('mask_jpeg_gray.tif');
  await stable();
  // Fitted, the image's centre is masked: the checkerboard shows through, not the black under the mask.
  await readout();
  assert.match(await text('statusValue'), /^Value: 0 {2}\(masked\)$/);
  const [r, g, b, a] = await centre();
  assert.ok(r === g && g === b && r > 0 && a === 255, `the checkerboard shows through: ${[r, g, b, a]}`);
  // On the left, at the same height, the mask leaves the image: its ramp, as JPEG keeps it.
  const left = await browser.evaluate(`(async () => {
    const stage = document.getElementById('stage');
    const value = document.getElementById('statusValue');
    value.textContent = '';
    const r = stage.getBoundingClientRect();
    const c = document.getElementById('canvas').getBoundingClientRect();
    const x = c.left + (r.width - Math.min(r.width, r.height)) / 2 + Math.min(r.width, r.height) * 0.05;
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: r.top + r.height / 2, bubbles: true, pointerId: 1 }));
    for (let i = 0; i < 200 && !value.textContent; i++) await new Promise((r) => setTimeout(r, 25));
    return [document.getElementById('statusPos').textContent, value.textContent];
  })()`);
  const [x, y] = position(left[0]);
  assert.ok(x + Math.floor(y / 2) < 1228, `${x}, ${y} is left by the mask`);
  const ramp = 100 + Math.floor(((x % 1024) + (y % 1024)) / 32);
  const value = Number(left[1].replace('Value: ', ''));
  assert.ok(Math.abs(value - ramp) <= 3, `${left[1]} at ${x}, ${y}, about ${ramp}`);
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }))`);
  assert.match(await text('info'), /MaskTransparency mask in the file/);
  assertNoLogs();
});

console.log('Metadata');

/** Clicks the View button of a text tag in the info panel, and waits for the metadata viewer. */
async function viewText(label) {
  await browser.evaluate(`(() => {
    if (document.getElementById('info').hidden) document.getElementById('infoToggle').click();
    const dt = [...document.querySelectorAll('#info dt')].find((e) => e.textContent === ${JSON.stringify(label)});
    dt.nextElementSibling.querySelector('button').click();
  })()`);
  await browser.waitFor(`!document.getElementById('metadata').hidden`);
}

/** Types a search into the metadata viewer and presses Enter, as the user would. */
const search = (query) =>
  browser.evaluate(`(() => {
    const input = document.getElementById('metadataSearch');
    input.value = ${JSON.stringify(query)};
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);

const key = (k) => browser.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
const currentMatch = () => browser.evaluate(`document.querySelector('#metadataBody .current')?.textContent ?? null`);
/** Clicks a button of the metadata viewer; resolves with what the viewer sent the host meanwhile. */
const click = (id) =>
  browser.evaluate(`(() => {
    const count = window.__host.messages.length;
    document.getElementById(${JSON.stringify(id)}).click();
    return window.__host.messages.slice(count);
  })()`);

await test('HTML metadata is shown as text, and nothing in it runs or loads', async () => {
  await open('meta_html.tif');
  await stable();
  await viewText('Description');
  assert.match(await browser.evaluate(`[...document.querySelectorAll('#info dd')].map((e) => e.textContent).join('|')`), /\|HTML, [\d,]+ charactersView\|/);
  assert.equal(await text('metadataTitle'), 'Description');
  assert.deepEqual(await browser.evaluate(`[...document.getElementById('metadataBody').children].map((e) => [e.className, e.textContent])`), [
    ['md-heading', 'Scan report'],
    ['md-heading', 'Acquisition'],
    ['md-text', 'Objective 40x, scanned on 2026-11-30.'],
    ['md-row md-pair', 'Exposure12 ms'],
    ['md-row md-pair', 'Gain2.5'],
    ['md-item', 'First note'],
    ['md-item', 'Second report (https://example.com/report)'],
  ]);
  await new Promise((r) => setTimeout(r, 300)); // time for an image to fail to load, were one made
  assert.equal(await browser.evaluate(`window.__pwned ?? null`), null);
  assert.equal(await browser.evaluate(`document.querySelectorAll('#metadata script, #metadata img, #metadata style, #metadata a').length`), 0);

  await search('gain');
  assert.equal(await text('metadataMatches'), '1 of 1');
  assert.equal(await currentMatch(), 'Gain2.5');
  assert.equal(await browser.evaluate(`document.querySelector('#metadataBody .current mark').textContent`), 'Gain');
  // The viewer's keys are its own: + does not zoom the image behind it; Escape closes it.
  const zoom = await text('zoomLabel');
  await key('+');
  assert.equal(await text('zoomLabel'), zoom);
  await key('Escape');
  assert.equal(await isHidden('metadata'), true);
  assert.equal(await browser.evaluate(`document.activeElement.className`), 'text-view');
  assertNoLogs();
});

await test('XML metadata is a tree that folds, searched past its first thousand elements', async () => {
  await open('meta_ome.tif');
  await stable();
  await viewText('Description');
  assert.match(await text('metadataKind'), /^XML, <OME>, [\d,]+ characters$/);
  const top = await browser.evaluate(
    `[...document.getElementById('metadataBody').children].map((e) => e.tagName === 'DETAILS' ? e.querySelector('summary').textContent : e.textContent)`,
  );
  assert.deepEqual(top, ['<?xml version="1.0" encoding="UTF-8"?>', '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="test & fixtures">']);
  // Open down to depth 2: the image, but not its pixels, nor the 1500 entries of the annotation.
  const folded = (start) =>
    browser.evaluate(`!(([...document.querySelectorAll('#metadataBody summary')].find((s) => s.textContent.startsWith(${JSON.stringify(start)}))).parentElement.open)`);
  assert.equal(await folded('<Image'), false);
  assert.equal(await folded('<Pixels'), true);
  assert.equal(await browser.evaluate(`document.querySelectorAll('#metadataBody .xml-row').length < 50`), true);

  await search('key1400');
  assert.equal(await text('metadataMatches'), '1 of 1');
  assert.equal(await currentMatch(), '<M K="key1400">value1400</M>');
  assert.equal(await browser.evaluate(`document.querySelector('#metadataBody .metadata-more').textContent`), 'Show 99 more of 99');
  await search('KEY14');
  assert.equal(await text('metadataMatches'), '1 of 111');
  await search('KEY14');
  assert.equal(await text('metadataMatches'), '2 of 111');
  assert.equal(await currentMatch(), '<M K="key140">value140</M>');
  await search('no such thing');
  assert.equal(await text('metadataMatches'), 'No matches');

  const [opened] = await click('metadataOpen');
  assert.equal(opened.type, 'openText');
  assert.deepEqual(opened.items.map((i) => [i.label, i.language]), [['Description', 'xml']]);
  const { text: formatted } = opened.items[0];
  assert.ok(formatted.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<OME xmlns='), formatted.slice(0, 100));
  assert.ok(formatted.includes('Creator="test &amp; fixtures">\n  <Image ID="Image:0" Name="cells">\n    <Pixels '));
  assert.ok(formatted.includes('PhysicalSizeXUnit="µm"'));
  assert.ok(formatted.includes('\n        <M K="key3">value3</M>\n'));
  const [copied] = await click('metadataCopy');
  assert.equal(copied.type, 'copy');
  assert.ok(copied.text.startsWith('<?xml version="1.0" encoding="UTF-8"?><OME xmlns='), 'the text as the file holds it');
  assertNoLogs();
});

await test('a long plain text is cut in the info panel and shown whole by line', async () => {
  await open('meta_long_text.tif');
  await stable();
  await viewText('Description');
  assert.match(await text('metadataKind'), /^Text, [\d,]+ characters$/);
  assert.equal(await browser.evaluate(`document.querySelectorAll('#metadataBody .md-line').length`), 200);
  await search('line 199:');
  assert.equal(await currentMatch(), 'line 199: setting 1393 applied');
  assertNoLogs();
});

await test('the command opens the text tags of the page, XML on one line indented', async () => {
  await open('meta_xmp_gdal.tif');
  await stable();
  const message = await browser.evaluate(`window.__host.command('openMetadata')`);
  assert.deepEqual(
    message.items.map((i) => [i.label, i.language]),
    [['Description', 'plaintext'], ['Software', 'plaintext'], ['XMP', 'xml'], ['GDAL metadata', 'xml']],
  );
  assert.equal(message.items[0].text, 'A DEM');
  assert.match(message.items[2].text, /^<\?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"\?>\n<x:xmpmeta xmlns:x="adobe:ns:meta\/">\n  <rdf:RDF /);
  assert.match(message.items[2].text, /<dc:title>Größe<\/dc:title>/);
  assert.ok(message.items[3].text.startsWith('<GDALMetadata>\n  <Item name="DESCRIPTION"'), 'written on lines already: as it is');
  assertNoLogs();
});

await browser.close();
server.close();
console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
