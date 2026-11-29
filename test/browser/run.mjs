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

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await launch(chrome);
const fixture = (name) => join(fixtures, name);

/** The viewer shows the page and has nothing left to load. */
const settled = `(() => {
  const size = document.getElementById('statusSize').textContent;
  return size !== '' && document.getElementById('statusProgress').textContent === '' && document.getElementById('progress').hidden;
})()`;

async function open(name, query = '') {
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
    value.textContent = '';
    const r = stage.getBoundingClientRect();
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, pointerId: 1 }));
    for (let i = 0; i < 200 && !value.textContent; i++) await new Promise((r) => setTimeout(r, 25));
    return [document.getElementById('statusPos').textContent, value.textContent];
  })()`);
  // "R 255  G 0  B 0" or "Value: 28": the last word of each part is the number.
  return { pos, values: text.split(/\s{2,}/).map((part) => Number(part.trim().split(/\s+/).pop())) };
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
    console.log(`  ✗ ${name}\n    ${String(error.stack ?? error).split('\n').slice(0, 3).join('\n    ')}`);
  }
}

console.log('Formats (value at the centre)');
for (const [name, expected, tolerance = 0] of [
  // Decoded by the browser: native JPEG (strips; tiles, reduced size when zoomed out), WebP.
  ['ycbcr_jpeg.tif', [255, 0, 0], 4],
  ['ycbcr_jpeg_tiled.tif', [127.5, 127.5, 128], 6],
  ['webp_rgb.tif', [255, 0, 0], 12],
  // WebAssembly decoders, which the content security policy must allow.
  ['lerc_f32.tif', [28]],
  ['float32_nan_zstd_pred.tif', [Math.fround(Math.fround(Math.sin(200 / 30)) * Math.fround(Math.cos(150 / 25)))], 1e-5],
  ['gray12_be.tif', [2073]],
  ['pyramid_bigtiff.tif', [0, 0, 0]],
  ['subifd_pyramid.tif', [0]],
  ['uncompressed_u16.tif', [44800]],
  ['nodata_f32_short.tif', [28]],
]) {
  await test(name, async () => {
    await open(name);
    await stable();
    assert.equal(await message(), '');
    assert.ok((await drawn()) > 0, 'nothing drawn');
    assertClose((await readout()).values, expected, tolerance, 'readout');
    assertNoLogs();
  });
}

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
  await open('uncompressed_u16.tif');
  await stable();
  assert.equal(await browser.evaluate(`document.getElementById('zoomLabel').textContent`), before.zoom);
  assert.equal(await browser.evaluate(`document.getElementById('tone').value`), 'percentile');
  assert.equal(await browser.evaluate(`document.getElementById('info').hidden`), false);
  assert.equal((await readout()).pos, before.at, 'the same pixel should be at the centre');
  assertNoLogs();
});

await browser.close();
server.close();
console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
